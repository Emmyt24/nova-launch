/**
 * Regression tests: event cursors are committed only after projection writes succeed.
 *
 * - A cursor is saved (and become the in-memory lastCursor) only once processEvent resolves.
 * - When a projection write fails, the cursor stays on the previous event, the failing
 *   event is not skipped, and the error propagates to the poll loop for retry.
 * - When the durable cursor save fails, the in-memory cursor is not advanced either.
 *
 * All tests use mocked Prisma / transport / leader election — no live database required.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../stellar-service-integration/stellar.service", () => ({ StellarService: class {} }));
vi.mock("../config/env", () => ({
  validateEnv: () => ({
    STELLAR_HORIZON_URL: "https://horizon-testnet.stellar.org",
    FACTORY_CONTRACT_ID: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABHFP",
    STELLAR_NETWORK: "testnet",
  }),
}));
vi.mock("../monitoring/metrics/projectionLagThresholds", () => ({
  PROJECTION_LAG_THRESHOLDS: {},
  determineThresholdStatus: () => "ok",
  generateThresholdAlert: () => null,
  LagWindow: class {
    record() {}
    getMaxLag() { return 0; }
    getAverageLag() { return 0; }
    getCount() { return 0; }
  },
}));
vi.mock("../services/webhookDeliveryService", () => ({ default: { triggerEvent: vi.fn() } }));
vi.mock("../services/governanceEventMapper", () => ({ default: { mapEvent: vi.fn() } }));
vi.mock("../services/governanceEventParser", () => ({ GovernanceEventParser: class { parseEvent = vi.fn(); } }));
vi.mock("../services/tokenEventParser", () => ({ TokenEventParser: class { parseEvent = vi.fn(); } }));
vi.mock("../services/streamEventParser", () => ({ StreamEventParser: class { parseEvent = vi.fn(); } }));
vi.mock("../services/vaultEventParser", () => ({
  parseVaultCreatedEvent: vi.fn(),
  parseVaultClaimedEvent: vi.fn(),
  parseVaultCancelledEvent: vi.fn(),
  parseVaultMetadataUpdatedEvent: vi.fn(),
}));
vi.mock("../services/eventVersioning/decoderRegistry", () => ({
  decodeEvent: () => ({ kind: "unknown" }),
  kindForTopic: () => "unknown",
}));
vi.mock("../stellar-service-integration/rate-limiter", () => ({
  isRetryableError: () => false,
  sleep: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../lib/metrics/index", () => ({
  register: { setDefaultLabels: vi.fn() },
}));
vi.mock("prom-client", () => ({
  Gauge: class {
    set = vi.fn();
  },
  Counter: class {
    inc = vi.fn();
  },
}));

import { EventCursorStore } from "../services/eventCursorStore";
import { StellarEventListener, HorizonTransport } from "../services/stellarEventListener";

// ─── helpers ─────────────────────────────────────────────────────────────────

function buildMockPrisma() {
  let stored: string | null = null;
  const upsert = vi.fn().mockImplementation(({ data, create }: any) => {
    stored = data?.value ?? create?.value ?? stored;
    return Promise.resolve({ key: "stellar_event_cursor", value: stored });
  });
  return {
    prisma: {
      integrationState: {
        findUnique: vi.fn().mockImplementation(() =>
          Promise.resolve(stored !== null ? { value: stored } : null)
        ),
        upsert,
      },
    } as any,
    upsert,
    stored: () => stored,
  };
}

function makeStellarEvent(ledger: number, seq = 1) {
  return {
    type: "contract_event",
    ledger,
    ledger_close_time: new Date(Date.now() - 1000).toISOString(),
    contract_id: "CTEST",
    id: `${ledger}-${seq}`,
    paging_token: `${ledger}-${seq}`,
    topic: ["unknown"],
    value: {},
    in_successful_contract_call: true,
    transaction_hash: `tx${ledger}${seq}`,
  };
}

function buildListener(events: ReturnType<typeof makeStellarEvent>[]) {
  const db = buildMockPrisma();
  const transport: HorizonTransport = {
    getEvents: vi.fn().mockResolvedValue({ data: { _embedded: { records: events } } }),
    getCurrentLedger: vi.fn().mockResolvedValue(null),
  };
  const listener = new StellarEventListener(transport);
  (listener as any).cursorStore = new EventCursorStore(db.prisma);
  (listener as any).lastCursor = null;
  (listener as any).fencingToken = 1;
  listener.setLeaderElection({
    validateFencingToken: vi.fn().mockResolvedValue(true),
  } as any);
  return { listener, db };
}

// ─── Successful path ─────────────────────────────────────────────────────────

describe("StellarEventListener: cursor commit after projection write (#2563)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("commits the cursor for each event only after its processing succeeds", async () => {
    const { listener, db } = buildListener([
      makeStellarEvent(100, 1),
      makeStellarEvent(100, 2),
    ]);
    const order: string[] = [];
    vi.spyOn(listener as any, "processEvent").mockImplementation(async (e: any) => {
      order.push(`process:${e.paging_token}`);
    });
    db.upsert.mockImplementation(({ create, update }: any) => {
      order.push(`save:${(create ?? update).value}`);
      return Promise.resolve({});
    });

    await (listener as any).fetchAndProcessEvents();

    expect(order).toEqual([
      "process:100-1",
      "save:100-1",
      "process:100-2",
      "save:100-2",
    ]);
    expect((listener as any).lastCursor).toBe("100-2");
  });
});

// ─── Failure paths ───────────────────────────────────────────────────────────

describe("StellarEventListener: cursor not committed when projection write fails (#2563)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("does not save the failing event's cursor and does not skip it", async () => {
    const { listener, db } = buildListener([
      makeStellarEvent(200, 1),
      makeStellarEvent(200, 2),
      makeStellarEvent(200, 3),
    ]);
    const processSpy = vi
      .spyOn(listener as any, "processEvent")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("projection write failed"))
      .mockResolvedValue(undefined);

    // processEvent is mocked to reject, so the error must reach the caller.
    await expect((listener as any).fetchAndProcessEvents()).rejects.toThrow(
      "projection write failed"
    );

    // Only the first event was committed.
    const saved = db.upsert.mock.calls.map((c: any) => (c[0].create ?? c[0].update).value);
    expect(saved).toEqual(["200-1"]);
    expect((listener as any).lastCursor).toBe("200-1");
    // Processing stopped at the failure; event 3 was never attempted.
    expect(processSpy).toHaveBeenCalledTimes(2);
  });

  it("does not advance the in-memory cursor when the durable save fails", async () => {
    const { listener, db } = buildListener([makeStellarEvent(300, 1)]);
    vi.spyOn(listener as any, "processEvent").mockResolvedValue(undefined);
    db.upsert.mockRejectedValueOnce(new Error("db unavailable"));

    await expect((listener as any).fetchAndProcessEvents()).rejects.toThrow("db unavailable");

    expect((listener as any).lastCursor).toBeNull();
  });

  it("retries the failed event from the last committed cursor on the next poll", async () => {
    const { listener } = buildListener([]);
    const transport = (listener as any).transport as { getEvents: ReturnType<typeof vi.fn> };
    // First poll delivers both events; second poll (resumed from the committed
    // cursor) delivers only the event that was not committed.
    transport.getEvents
      .mockResolvedValueOnce({ data: { _embedded: { records: [makeStellarEvent(400, 1), makeStellarEvent(400, 2)] } } })
      .mockResolvedValueOnce({ data: { _embedded: { records: [makeStellarEvent(400, 2)] } } });
    const processSpy = vi
      .spyOn(listener as any, "processEvent")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("transient write failure"))
      .mockResolvedValue(undefined);

    await expect((listener as any).fetchAndProcessEvents()).rejects.toThrow();
    await (listener as any).fetchAndProcessEvents();

    // Second poll resumes from the committed cursor and re-delivers event 400-2.
    expect(transport.getEvents).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ cursor: "400-1" })
    );
    const processed = processSpy.mock.calls.map((c: any) => c[0].paging_token);
    expect(processed).toEqual(["400-1", "400-2", "400-2"]);
    expect((listener as any).lastCursor).toBe("400-2");
  });
});
