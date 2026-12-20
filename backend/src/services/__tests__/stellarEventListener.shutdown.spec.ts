import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Regression coverage for #2569 (resources closed on shutdown) and #2570
// (lag metrics derived from committed ledger progress).
describe("StellarEventListener — shutdown and lag metrics (#2569, #2570)", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function makeListener(transport: any) {
    const { StellarEventListener } = await import("../stellarEventListener");
    const listener: any = new StellarEventListener(transport);
    vi.spyOn(listener.cursorStore, "save").mockResolvedValue(undefined);
    vi.spyOn(listener.leaderElection, "stop").mockResolvedValue(undefined);
    return listener;
  }

  it("aborts the in-flight Horizon request and exits the poll loop on stop()", async () => {
    let seenSignal: AbortSignal | undefined;
    const transport = {
      getEvents: vi.fn().mockImplementation(
        (_url: string, _params: unknown, signal?: AbortSignal) =>
          new Promise((_resolve, reject) => {
            seenSignal = signal;
            signal?.addEventListener("abort", () => reject(new Error("canceled")));
          })
      ),
    };
    const listener = await makeListener(transport);

    listener.isRunning = true;
    listener.shutdownController = new AbortController();
    listener.pollLoop = listener.pollEvents();
    await vi.waitFor(() => expect(transport.getEvents).toHaveBeenCalled());
    expect(seenSignal?.aborted).toBe(false);

    await listener.stop();

    expect(seenSignal?.aborted).toBe(true);
    expect(listener.isRunning).toBe(false);
    expect(listener.pollLoop).toBeNull();
    expect(listener.leaderElection.stop).toHaveBeenCalledTimes(1);
  });

  it("releases a pending poll interval wait on stop() without advancing time", async () => {
    vi.useFakeTimers();
    const transport = {
      getEvents: vi.fn().mockResolvedValue({ data: { _embedded: { records: [] } } }),
    };
    const listener = await makeListener(transport);

    listener.isRunning = true;
    listener.shutdownController = new AbortController();
    listener.pollLoop = listener.pollEvents();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.getEvents).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0); // waiting out POLL_INTERVAL_MS

    await listener.stop();

    expect(vi.getTimerCount()).toBe(0);
    expect(transport.getEvents).toHaveBeenCalledTimes(1);
  });

  it("stops processing the remaining events of a batch once shutdown is requested", async () => {
    const events = [1, 2, 3].map((n) => ({
      type: "contract",
      ledger: 100 + n,
      ledger_close_time: new Date().toISOString(),
      contract_id: "C",
      id: `e${n}`,
      paging_token: `${100 + n}-1`,
      topic: ["unknown_topic"],
      value: {},
      in_successful_contract_call: true,
      transaction_hash: `tx${n}`,
    }));
    const transport = {
      getEvents: vi.fn().mockResolvedValue({ data: { _embedded: { records: events } } }),
    };
    const listener = await makeListener(transport);
    listener.fencingToken = 1;
    vi.spyOn(listener.leaderElection, "validateFencingToken").mockResolvedValue(true);
    listener.shutdownController = new AbortController();
    const processed: string[] = [];
    vi.spyOn(listener, "processEvent").mockImplementation(async (e: any) => {
      processed.push(e.id);
      listener.shutdownController.abort(); // shutdown requested mid-batch
    });

    await listener.fetchAndProcessEvents();

    expect(processed).toEqual(["e1"]);
    expect(listener.lastCursor).toBe("101-1");
  });

  it("emits cursor lag as chain head minus the committed ledger", async () => {
    const { listenerLagTracker } = await import("../../lib/metrics/listenerLagMetrics");
    const transport = { getEvents: vi.fn() };
    const listener = await makeListener(transport);
    listenerLagTracker.reset();
    const { register } = await import("prom-client");
    const lagValue = async () =>
      (await register.getSingleMetric("listener_cursor_lag")!.get()).values[0]?.value;

    listenerLagTracker.recordChainHead(1000);
    listenerLagTracker.recordProcessedLedger(990);
    listener.emitCursorLagMetric();
    expect(await lagValue()).toBe(10);

    // Head advances while no events arrive: lag must follow on the next emit.
    listenerLagTracker.recordChainHead(1005);
    listener.emitCursorLagMetric();
    expect(await lagValue()).toBe(15);

    listenerLagTracker.recordProcessedLedger(1005);
    listener.emitCursorLagMetric();
    expect(await lagValue()).toBe(0);
  });

  it("does not emit cursor lag until both head and committed ledger are known", async () => {
    const { listenerLagTracker } = await import("../../lib/metrics/listenerLagMetrics");
    const listener = await makeListener({ getEvents: vi.fn() });
    listenerLagTracker.reset();
    const { register } = await import("prom-client");
    const gauge: any = register.getSingleMetric("listener_cursor_lag")!;
    gauge.set(42);

    listenerLagTracker.recordChainHead(500); // no processed ledger yet
    listener.emitCursorLagMetric();

    expect((await gauge.get()).values[0].value).toBe(42);
  });
});
