import { describe, it, expect, afterEach, vi } from "vitest";
import { CacheService } from "../cache";

// Regression coverage for #2571: concurrent misses for the same token key
// must share a single fetch, including when that fetch fails.
describe("CacheService — coalescing concurrent misses (#2571)", () => {
  let cache: CacheService<string>;

  afterEach(() => {
    cache.destroy();
  });

  it("shares one fetch between concurrent misses for the same key", async () => {
    cache = new CacheService<string>(1000);
    const fetcher = vi.fn().mockResolvedValue("v1");

    const results = await Promise.all([
      cache.getOrRevalidate("token-info:C1:", fetcher),
      cache.getOrRevalidate("token-info:C1:", fetcher),
      cache.getOrRevalidate("token-info:C1:", fetcher),
    ]);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.data)).toEqual(["v1", "v1", "v1"]);
  });

  it("does not coalesce misses for different keys", async () => {
    cache = new CacheService<string>(1000);
    const fetcher = vi.fn().mockImplementation(async () => "v");

    await Promise.all([
      cache.getOrRevalidate("token-info:C1:", fetcher),
      cache.getOrRevalidate("token-info:C2:", fetcher),
    ]);

    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("propagates a failed shared fetch to every waiter and allows a retry", async () => {
    cache = new CacheService<string>(1000);
    const failing = vi.fn().mockRejectedValue(new Error("upstream down"));

    const settled = await Promise.allSettled([
      cache.getOrRevalidate("k", failing),
      cache.getOrRevalidate("k", failing),
    ]);

    expect(failing).toHaveBeenCalledTimes(1);
    expect(settled.every((r) => r.status === "rejected")).toBe(true);

    const recovered = vi.fn().mockResolvedValue("ok");
    const result = await cache.getOrRevalidate("k", recovered);
    expect(result).toEqual({ data: "ok", status: "miss" });
    expect(recovered).toHaveBeenCalledTimes(1);
  });

  it("does not leave a rejected fetch registered when the fetcher throws synchronously", async () => {
    cache = new CacheService<string>(1000);
    const throwing = vi.fn().mockImplementation(() => {
      throw new Error("sync failure");
    });

    await expect(cache.getOrRevalidate("k", throwing)).rejects.toThrow("sync failure");

    // The failed attempt must not keep coalescing later misses for this key.
    const fetcher = vi.fn().mockResolvedValue("v1");
    const result = await cache.getOrRevalidate("k", fetcher);
    expect(result.data).toBe("v1");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("serves the cached value after the shared fetch completes", async () => {
    cache = new CacheService<string>(1000);
    const fetcher = vi.fn().mockResolvedValue("v1");

    await Promise.all([
      cache.getOrRevalidate("k", fetcher),
      cache.getOrRevalidate("k", fetcher),
    ]);
    const next = await cache.getOrRevalidate("k", fetcher);

    expect(next).toEqual({ data: "v1", status: "hit" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
