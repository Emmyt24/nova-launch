/**
 * Unit tests — stellarEventListener MAX_CATCHUP_LEDGERS NaN guard
 * Issue: #1998 — Fix the Stellar Event Listener's Catchup Safety Cap Silently
 *                Disabling on a Malformed Env Var
 *
 * Verifies that a malformed MAX_CATCHUP_LEDGERS env var causes the module to
 * fall back to the documented default of 1000 and continue triggering the
 * reset-to-tip path when the cursor is excessively stale.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// ---------------------------------------------------------------------------
// Issue #1998 — malformed MAX_CATCHUP_LEDGERS must not silently disable the
//               catchup safety cap
// ---------------------------------------------------------------------------

describe("StellarEventListener — malformed MAX_CATCHUP_LEDGERS (Issue #1998)", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it("exports MAX_CATCHUP_LEDGERS as 1000 (the default) when MAX_CATCHUP_LEDGERS is a non-numeric string", async () => {
    process.env.MAX_CATCHUP_LEDGERS = "not-a-number";

    // Re-import so the module picks up the new env var value
    const mod = await import("../stellarEventListener");
    const { MAX_CATCHUP_LEDGERS } = mod;

    expect(Number.isFinite(MAX_CATCHUP_LEDGERS)).toBe(true);
    expect(MAX_CATCHUP_LEDGERS).toBe(1000);
  });

  it("exports MAX_CATCHUP_LEDGERS as 1000 when the env var is set to '0'", async () => {
    process.env.MAX_CATCHUP_LEDGERS = "0";

    const { MAX_CATCHUP_LEDGERS } = await import("../stellarEventListener");
    expect(MAX_CATCHUP_LEDGERS).toBe(1000);
  });

  it("exports MAX_CATCHUP_LEDGERS as 1000 when the env var is empty", async () => {
    process.env.MAX_CATCHUP_LEDGERS = "";

    const { MAX_CATCHUP_LEDGERS } = await import("../stellarEventListener");
    // Empty string parseInt → NaN; must fall back to 1000
    expect(MAX_CATCHUP_LEDGERS).toBe(1000);
  });

  it("uses the configured value when MAX_CATCHUP_LEDGERS is a valid positive integer", async () => {
    process.env.MAX_CATCHUP_LEDGERS = "500";

    const { MAX_CATCHUP_LEDGERS } = await import("../stellarEventListener");
    expect(MAX_CATCHUP_LEDGERS).toBe(500);
  });

  it("retains the durable cursor when lag exceeds the default cap, so missed ledgers are replayed (Issue #2564)", async () => {
    // Arrange — inject a malformed env var so the module uses the fallback (1000)
    process.env.MAX_CATCHUP_LEDGERS = "garbage";

    const { StellarEventListener } = await import("../stellarEventListener");

    // Create a listener instance with a stub transport that reports a live ledger
    // far ahead of the cursor (lag = 5000 ledgers — well beyond the 1000 default)
    const FAR_AHEAD_LEDGER = 6000;
    const STALE_LEDGER     = 1000; // cursor is at ledger 1000, live tip is 6000

    const fakeTransport = {
      getEvents: vi.fn().mockResolvedValue({ data: { _embedded: { records: [] } } }),
      getCurrentLedger: vi.fn().mockResolvedValue(FAR_AHEAD_LEDGER),
    };

    const listener = new StellarEventListener(fakeTransport);

    // Seed a stale cursor in the cursor store
    const cursorStore = (listener as any).cursorStore;
    vi.spyOn(cursorStore, "load").mockResolvedValue(String(STALE_LEDGER));
    vi.spyOn(cursorStore, "save").mockResolvedValue(undefined);
    vi.spyOn(cursorStore, "getCursorLag").mockResolvedValue(
      FAR_AHEAD_LEDGER - STALE_LEDGER // = 5000
    );

    // Inject the stale cursor directly so applyCatchupPolicyIfNeeded sees it
    (listener as any).lastCursor = String(STALE_LEDGER);

    // Act
    await (listener as any).applyCatchupPolicyIfNeeded();

    // Assert — the cursor must be retained so the missed range is replayed.
    // Lag > cap (1000) is still detected: it is reported via the warn log and
    // the cursor_lag gauge, not by discarding progress.
    expect((listener as any).lastCursor).toBe(String(STALE_LEDGER));
  });

  it("resumes from the retained cursor and fetches the missed range in bounded pages after reconnect (Issue #2564)", async () => {
    process.env.MAX_CATCHUP_LEDGERS = "1000";
    process.env.LISTENER_BATCH_SIZE = "50";
    vi.resetModules();

    const { StellarEventListener } = await import("../stellarEventListener");

    const STALE_LEDGER = 1000;
    const page = [{ paging_token: "1001-1", ledger: 1001, type: "contract" }];
    const requests: any[] = [];
    const fakeTransport = {
      getEvents: vi.fn(async (_url: string, params: any) => {
        requests.push(params);
        return { data: { _embedded: { records: requests.length === 1 ? page : [] } } };
      }),
      getCurrentLedger: vi.fn().mockResolvedValue(6000),
    };

    const listener = new StellarEventListener(fakeTransport);
    const cursorStore = (listener as any).cursorStore;
    vi.spyOn(cursorStore, "load").mockResolvedValue(`${STALE_LEDGER}-1`);
    vi.spyOn(cursorStore, "save").mockResolvedValue(undefined);
    vi.spyOn(cursorStore, "getCursorLag").mockResolvedValue(5000);
    vi.spyOn(listener as any, "processEvent").mockResolvedValue(undefined);
    (listener as any).fencingToken = 1;
    (listener as any).leaderElection = {
      validateFencingToken: async () => true,
    };

    await (listener as any).applyCatchupPolicyIfNeeded();
    await (listener as any).fetchAndProcessEvents();

    expect(requests[0].cursor).toBe(`${STALE_LEDGER}-1`);
    expect(requests[0].limit).toBe(50);
    expect(requests[0].order).toBe("asc");
    expect((listener as any).lastCursor).toBe("1001-1");
  });

  it("does NOT reset cursor when lag is within the default cap (1000 ledgers) even with malformed env var", async () => {
    process.env.MAX_CATCHUP_LEDGERS = "garbage";

    const { StellarEventListener } = await import("../stellarEventListener");

    const LIVE_LEDGER   = 1500;
    const CURSOR_LEDGER = 600; // lag = 900, which is < 1000

    const fakeTransport = {
      getEvents: vi.fn().mockResolvedValue({ data: { _embedded: { records: [] } } }),
      getCurrentLedger: vi.fn().mockResolvedValue(LIVE_LEDGER),
    };

    const listener = new StellarEventListener(fakeTransport);

    const cursorStore = (listener as any).cursorStore;
    vi.spyOn(cursorStore, "load").mockResolvedValue(String(CURSOR_LEDGER));
    vi.spyOn(cursorStore, "save").mockResolvedValue(undefined);
    vi.spyOn(cursorStore, "getCursorLag").mockResolvedValue(
      LIVE_LEDGER - CURSOR_LEDGER // = 900
    );

    (listener as any).lastCursor = String(CURSOR_LEDGER);

    await (listener as any).applyCatchupPolicyIfNeeded();

    // Cursor must remain (lag 900 < cap 1000), not reset
    expect((listener as any).lastCursor).toBe(String(CURSOR_LEDGER));
  });
});

// ---------------------------------------------------------------------------
// LISTENER_BATCH_SIZE — bounds the Horizon page size per poll
// ---------------------------------------------------------------------------

describe("StellarEventListener — LISTENER_BATCH_SIZE catch-up bound", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    delete process.env.LISTENER_BATCH_SIZE;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it("defaults to 100 when LISTENER_BATCH_SIZE is unset", async () => {
    const { LISTENER_BATCH_SIZE } = await import("../stellarEventListener");
    expect(LISTENER_BATCH_SIZE).toBe(100);
  });

  it("uses the configured value when it is a valid positive integer", async () => {
    process.env.LISTENER_BATCH_SIZE = "50";
    const { LISTENER_BATCH_SIZE } = await import("../stellarEventListener");
    expect(LISTENER_BATCH_SIZE).toBe(50);
  });

  it("clamps values above Horizon's page limit (200)", async () => {
    process.env.LISTENER_BATCH_SIZE = "5000";
    const { LISTENER_BATCH_SIZE } = await import("../stellarEventListener");
    expect(LISTENER_BATCH_SIZE).toBe(200);
  });

  it.each(["garbage", "0", "-5", ""])("falls back to 100 for malformed value %j", async (raw) => {
    process.env.LISTENER_BATCH_SIZE = raw;
    const { LISTENER_BATCH_SIZE } = await import("../stellarEventListener");
    expect(LISTENER_BATCH_SIZE).toBe(100);
  });

  it("requests exactly LISTENER_BATCH_SIZE events per poll and processes at most one page", async () => {
    process.env.LISTENER_BATCH_SIZE = "25";
    const { StellarEventListener, LISTENER_BATCH_SIZE } = await import("../stellarEventListener");
    expect(LISTENER_BATCH_SIZE).toBe(25);

    const getEvents = vi.fn().mockResolvedValue({ data: { _embedded: { records: [] } } });
    const listener = new StellarEventListener({ getEvents, getCurrentLedger: vi.fn().mockResolvedValue(null) });
    (listener as any).cursorStore = { load: vi.fn(), save: vi.fn() };
    (listener as any).lastCursor = null;

    await (listener as any).fetchAndProcessEvents();

    expect(getEvents).toHaveBeenCalledTimes(1);
    const [, params] = getEvents.mock.calls[0];
    expect(params.limit).toBe(25);
  });

  it("propagates Horizon failures to the caller instead of swallowing them", async () => {
    const { StellarEventListener } = await import("../stellarEventListener");
    const failure = Object.assign(new Error("Horizon unavailable"), {
      isAxiosError: true,
      response: { status: 503 },
    });
    const listener = new StellarEventListener({
      getEvents: vi.fn().mockRejectedValue(failure),
      getCurrentLedger: vi.fn().mockResolvedValue(null),
    });
    (listener as any).lastCursor = null;

    await expect((listener as any).fetchAndProcessEvents()).rejects.toThrow("Horizon unavailable");
  });
});
