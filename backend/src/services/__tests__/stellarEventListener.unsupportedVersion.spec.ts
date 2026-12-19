/**
 * Unit tests — unsupported event versions are routed to an observable
 * recovery path (warning log + `events_processed_total{status="unsupported"}`)
 * instead of being dropped silently.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../lib/metrics", () => ({
  IntegrationMetrics: {
    recordEventProcessed: vi.fn(),
    recordIngestionLag: vi.fn(),
  },
}));

import { StellarEventListener } from "../stellarEventListener";
import { logger } from "../../lib/logger";
import { IntegrationMetrics } from "../../lib/metrics";

function makeEvent(topic0: string, overrides: Record<string, unknown> = {}) {
  return {
    type: "contract",
    ledger: 4242,
    ledger_close_time: "2026-09-26T12:00:00.000Z",
    contract_id: "CABC",
    id: "event-unsupported-1",
    paging_token: "4242-1",
    topic: [topic0, "GASSET"],
    value: { secret_memo: "do-not-log" },
    in_successful_contract_call: true,
    transaction_hash: "tx-unsupported",
    ...overrides,
  } as any;
}

describe("StellarEventListener — unsupported event versions", () => {
  let listener: StellarEventListener;

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.clearAllMocks();
    listener = new StellarEventListener({
      getEvents: vi.fn(),
      getCurrentLedger: vi.fn(),
    } as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("records an unsupported metric and a warning for an unregistered topic version", async () => {
    await (listener as any).processEvent(makeEvent("prop_cr_v9"));

    expect(IntegrationMetrics.recordEventProcessed).toHaveBeenCalledWith(
      "unknown",
      "unsupported"
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "Unsupported event version routed to recovery path",
      { topic: "prop_cr_v9", eventId: "event-unsupported-1", ledger: 4242 }
    );
  });

  it("does not log the event payload or record a success/error status", async () => {
    await (listener as any).processEvent(makeEvent("prop_cr_v9"));

    const logged = JSON.stringify((logger.warn as any).mock.calls);
    expect(logged).not.toContain("do-not-log");
    expect(IntegrationMetrics.recordEventProcessed).not.toHaveBeenCalledWith(
      expect.anything(),
      "success"
    );
    expect(IntegrationMetrics.recordEventProcessed).not.toHaveBeenCalledWith(
      expect.anything(),
      "error"
    );
  });

  it("still returns normally so the listener keeps advancing past the event", async () => {
    await expect(
      (listener as any).processEvent(makeEvent("future_topic_v2"))
    ).resolves.toBeUndefined();
  });
});
