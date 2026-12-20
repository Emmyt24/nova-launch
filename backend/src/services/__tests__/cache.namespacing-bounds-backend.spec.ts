import { describe, it, expect, afterEach, vi } from "vitest";
import {
  CacheService,
  GovernanceProposalCache,
  MAX_CACHE_KEY_PART_LENGTH,
  SharedCacheBackend,
  boundCacheKeyPart,
  redisCacheBackend,
} from "../cache";
import { asyncContext } from "../../lib/async-context";

const inTenant = <R>(tenantId: string, fn: () => R): R =>
  asyncContext.run({ correlationId: `test-${tenantId}`, tenantId }, fn);

const deferred = <V>() => {
  let resolve!: (value: V) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<V>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function memoryBackend(): SharedCacheBackend & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    del: vi.fn(async (key: string) => {
      store.delete(key);
    }),
  };
}

describe("CacheService — network and tenant namespacing (#2574)", () => {
  let cache: CacheService<string>;
  afterEach(() => cache.destroy());

  it("does not serve one tenant's record to another tenant", () => {
    cache = new CacheService<string>(1000);

    inTenant("tenant-a", () => cache.set("token:C1", "a-value"));

    expect(inTenant("tenant-a", () => cache.get("token:C1"))).toBe("a-value");
    expect(inTenant("tenant-b", () => cache.get("token:C1"))).toBeNull();
    expect(cache.get("token:C1")).toBeNull(); // no tenant context at all
  });

  it("keeps same-named records for different tenants independent", () => {
    cache = new CacheService<string>(1000);

    inTenant("tenant-a", () => cache.set("k", "a"));
    inTenant("tenant-b", () => cache.set("k", "b"));

    expect(inTenant("tenant-a", () => cache.get("k"))).toBe("a");
    expect(inTenant("tenant-b", () => cache.get("k"))).toBe("b");
  });

  it("does not let a tenant id containing the separator collide with another scope", () => {
    cache = new CacheService<string>(1000);

    inTenant("a\u0001b", () => cache.set("c", "tricky"));

    expect(inTenant("a", () => cache.get("b\u0001c"))).toBeNull();
  });

  it("namespaces by Stellar network", () => {
    const testnet = new CacheService<string>(1000, 0, { network: "testnet" });
    const mainnet = new CacheService<string>(1000, 0, { network: "mainnet" });
    const backend = memoryBackend();
    cache = new CacheService<string>(1000, 0, { network: "testnet", backend });
    const mainnetShared = new CacheService<string>(1000, 0, { network: "mainnet", backend });

    testnet.set("k", "t");
    expect(mainnet.get("k")).toBeNull();

    return cache
      .getOrRevalidate("k", async () => "testnet-value")
      .then(async () => {
        await flush();
        const result = await mainnetShared.getOrRevalidate("k", async () => "mainnet-value");
        expect(result.data).toBe("mainnet-value");
        expect([...backend.store.keys()].some((key) => key.startsWith("testnet:"))).toBe(true);
        testnet.destroy();
        mainnet.destroy();
        mainnetShared.destroy();
      });
  });

  it("scopes getOrRevalidate and invalidate per tenant", async () => {
    cache = new CacheService<string>(1000);
    const fetcher = vi.fn(async () => "v");

    await inTenant("a", () => cache.getOrRevalidate("k", fetcher));
    await inTenant("b", () => cache.getOrRevalidate("k", fetcher));
    expect(fetcher).toHaveBeenCalledTimes(2);

    inTenant("a", () => cache.invalidate("k"));
    expect(inTenant("a", () => cache.getState("k"))).toBe("missing");
    expect(inTenant("b", () => cache.getState("k"))).toBe("fresh");
  });

  it("pattern invalidation reaches the key in every tenant scope", () => {
    cache = new CacheService<string>(1000);
    inTenant("a", () => cache.set("token-info:C1:", "a"));
    inTenant("b", () => cache.set("token-info:C1:", "b"));
    inTenant("b", () => cache.set("token-info:C2:", "other"));

    cache.invalidatePattern(/^token-info:C1:/);

    expect(inTenant("a", () => cache.get("token-info:C1:"))).toBeNull();
    expect(inTenant("b", () => cache.get("token-info:C1:"))).toBeNull();
    expect(inTenant("b", () => cache.get("token-info:C2:"))).toBe("other");
  });
});

describe("CacheService — refreshes never overwrite newer values (#2575)", () => {
  let cache: CacheService<string>;
  afterEach(() => {
    cache.destroy();
    vi.useRealTimers();
  });

  it("a miss fetch that resolves after a newer set() does not overwrite it", async () => {
    cache = new CacheService<string>(1000);
    const slow = deferred<string>();

    const pending = cache.getOrRevalidate("k", () => slow.promise);
    cache.set("k", "newer");
    slow.resolve("older-fetch");
    const result = await pending;

    expect(result.data).toBe("older-fetch"); // the caller still gets what it asked for
    expect(cache.get("k")).toBe("newer");
  });

  it("a stale background refresh does not overwrite a value set while it ran", async () => {
    vi.useFakeTimers();
    cache = new CacheService<string>(1000, 5000);
    cache.set("k", "stale-seed");
    vi.advanceTimersByTime(1500); // now stale
    const slow = deferred<string>();

    const result = await cache.getOrRevalidate("k", () => slow.promise);
    expect(result.status).toBe("stale");
    cache.set("k", "fresh-from-event");
    slow.resolve("late-refresh");
    await flush();

    expect(cache.get("k")).toBe("fresh-from-event");
  });

  it("still stores a refresh when nothing newer was written", async () => {
    vi.useFakeTimers();
    cache = new CacheService<string>(1000, 5000);
    cache.set("k", "old");
    vi.advanceTimersByTime(1500);

    await cache.getOrRevalidate("k", async () => "refreshed");
    await flush();

    expect(cache.get("k")).toBe("refreshed");
  });

  it("stores a refresh whose stale entry expired and was evicted while it ran", async () => {
    vi.useFakeTimers();
    cache = new CacheService<string>(1000, 1000);
    cache.set("k", "old");
    vi.advanceTimersByTime(1500);
    const slow = deferred<string>();

    await cache.getOrRevalidate("k", () => slow.promise);
    vi.advanceTimersByTime(5000);
    cache.get("k"); // lazily evicts the expired entry
    slow.resolve("refreshed");
    await flush();

    expect(cache.get("k")).toBe("refreshed");
  });
});

describe("CacheService — bounded key cardinality (#2576)", () => {
  let cache: CacheService<string>;
  afterEach(() => cache.destroy());

  it("never holds more than maxEntries and evicts the least recently used", () => {
    cache = new CacheService<string>(1000, 0, { maxEntries: 3 });

    cache.set("a", "1");
    cache.set("b", "2");
    cache.set("c", "3");
    cache.get("a"); // a is now the most recently used
    cache.set("d", "4");

    expect(cache.get("b")).toBeNull(); // least recently used was evicted
    expect(cache.get("a")).toBe("1");
    expect(cache.get("c")).toBe("3");
    expect(cache.get("d")).toBe("4");
    expect(cache.getStats().size).toBe(3);
    expect(cache.getStats().evictions).toBe(1);
  });

  it("stays bounded under an attacker-style stream of distinct keys", () => {
    cache = new CacheService<string>(1000, 0, { maxEntries: 50 });

    for (let i = 0; i < 5_000; i++) cache.set(`filter:${i}`, "v");

    expect(cache.getStats().size).toBe(50);
    expect(cache.getStats().evictions).toBe(4_950);
  });

  it("overwriting an existing key does not evict anything", () => {
    cache = new CacheService<string>(1000, 0, { maxEntries: 2 });
    cache.set("a", "1");
    cache.set("b", "2");

    cache.set("a", "1b");

    expect(cache.getStats().evictions).toBe(0);
    expect(cache.get("a")).toBe("1b");
    expect(cache.get("b")).toBe("2");
  });

  it("ignores a non-positive maxEntries instead of disabling the cache", () => {
    cache = new CacheService<string>(1000, 0, { maxEntries: 0 });

    cache.set("a", "1");

    expect(cache.get("a")).toBe("1");
  });

  it("boundCacheKeyPart keeps short parts and digests long ones deterministically", () => {
    const short = "status=active";
    const long = "x".repeat(MAX_CACHE_KEY_PART_LENGTH + 1);

    expect(boundCacheKeyPart(short)).toBe(short);
    expect(boundCacheKeyPart("y".repeat(MAX_CACHE_KEY_PART_LENGTH))).toHaveLength(
      MAX_CACHE_KEY_PART_LENGTH
    );
    expect(boundCacheKeyPart(long)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(boundCacheKeyPart(long)).toBe(boundCacheKeyPart(long));
    expect(boundCacheKeyPart(long)).not.toBe(boundCacheKeyPart(long + "y"));
  });

  it("GovernanceProposalCache bounds user-controlled filters in length and count", () => {
    const governance = new GovernanceProposalCache(1000);
    const hugeFilter = "f".repeat(1_000_000);

    governance.setProposalsList([{ id: 1 }], hugeFilter);
    expect(governance.getProposalsList(hugeFilter)).toEqual([{ id: 1 }]);

    for (let i = 0; i < 5_000; i++) governance.setProposalsList([], `filter-${i}`);
    expect(governance.getStats().size).toBeLessThanOrEqual(1_000);

    governance.invalidateAllLists();
    expect(governance.getProposalsList(hugeFilter)).toBeNull();
    governance.destroy();
  });
});

describe("CacheService — Redis unavailability (#2573)", () => {
  let cache: CacheService<string>;
  afterEach(() => {
    cache.destroy();
    vi.useRealTimers();
  });

  it("serves from the origin when every backend call rejects", async () => {
    const backend: SharedCacheBackend = {
      get: vi.fn().mockRejectedValue(new Error("ECONNREFUSED")),
      set: vi.fn().mockRejectedValue(new Error("ECONNREFUSED")),
      del: vi.fn().mockRejectedValue(new Error("ECONNREFUSED")),
    };
    cache = new CacheService<string>(1000, 0, { backend });

    const result = await cache.getOrRevalidate("k", async () => "origin");

    expect(result).toEqual({ data: "origin", status: "miss" });
    expect(cache.get("k")).toBe("origin"); // in-memory layer keeps working
    expect(cache.getStats().backendErrors).toBeGreaterThan(0);
  });

  it("does not hang on a backend that never answers", async () => {
    vi.useFakeTimers();
    const backend: SharedCacheBackend = {
      get: vi.fn(() => new Promise<string | null>(() => undefined)),
      set: vi.fn(() => new Promise<void>(() => undefined)),
      del: vi.fn(() => new Promise<void>(() => undefined)),
    };
    cache = new CacheService<string>(1000, 0, { backend, backendTimeoutMs: 100 });

    const pending = cache.getOrRevalidate("k", async () => "origin");
    await vi.advanceTimersByTimeAsync(150);

    await expect(pending).resolves.toEqual({ data: "origin", status: "miss" });
  });

  it("skips the backend during the cooldown and retries it afterwards", async () => {
    vi.useFakeTimers();
    const backend = memoryBackend();
    (backend.get as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("down"));
    cache = new CacheService<string>(10, 0, { backend, backendCooldownMs: 1000 });

    await cache.getOrRevalidate("a", async () => "1"); // get fails -> backend marked down
    await flush();
    const callsAfterFailure = (backend.get as ReturnType<typeof vi.fn>).mock.calls.length;
    await cache.getOrRevalidate("b", async () => "2");
    expect((backend.get as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsAfterFailure);

    await vi.advanceTimersByTimeAsync(1500);
    await cache.getOrRevalidate("c", async () => "3");
    expect((backend.get as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsAfterFailure + 1);
  });

  it("uses a shared value on a miss and skips the origin", async () => {
    const backend = memoryBackend();
    const writer = new CacheService<string>(1000, 0, { backend });
    await writer.getOrRevalidate("k", async () => "from-origin");
    await flush();
    const reader = new CacheService<string>(1000, 0, { backend });
    const fetcher = vi.fn(async () => "should-not-run");

    const result = await reader.getOrRevalidate("k", fetcher);

    expect(result.data).toBe("from-origin");
    expect(fetcher).not.toHaveBeenCalled();
    writer.destroy();
    cache = reader;
  });

  it("treats a corrupt shared record as a miss, not an outage", async () => {
    const backend = memoryBackend();
    cache = new CacheService<string>(1000, 0, { backend, network: "testnet" });
    backend.store.set("testnet::k", "{not json");
    const fetcher = vi.fn(async () => "origin");

    const result = await cache.getOrRevalidate("k", fetcher);

    expect(result.data).toBe("origin");
    expect(cache.getStats().backendErrors).toBe(0);
  });

  it("revalidation of a stale entry bypasses the shared copy", async () => {
    vi.useFakeTimers();
    const backend = memoryBackend();
    cache = new CacheService<string>(1000, 5000, { backend });
    await cache.getOrRevalidate("k", async () => "v1");
    await flush();
    vi.advanceTimersByTime(1500);
    const fetcher = vi.fn(async () => "v2");

    await cache.getOrRevalidate("k", fetcher);
    await flush();

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cache.get("k")).toBe("v2");
  });

  it("invalidate removes the shared copy and keeps working if that fails", async () => {
    const backend = memoryBackend();
    cache = new CacheService<string>(1000, 0, { backend });
    await cache.getOrRevalidate("k", async () => "v1");
    await flush();
    expect(backend.store.size).toBe(1);

    cache.invalidate("k");
    await flush();
    expect(backend.store.size).toBe(0);

    (backend.del as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("down"));
    expect(() => cache.invalidate("k")).not.toThrow();
  });

  it("does not put unserialisable values into the shared backend", async () => {
    const backend = memoryBackend();
    const bigints = new CacheService<unknown>(1000, 0, { backend });

    const result = await bigints.getOrRevalidate("k", async () => ({ n: BigInt(1) }));
    await flush();

    expect(result.status).toBe("miss");
    expect(backend.store.size).toBe(0);
    expect(bigints.getStats().backendErrors).toBe(0);
    bigints.destroy();
    cache = new CacheService<string>(1000);
  });

  it("redisCacheBackend maps get/set/del onto a prefixed redis client", async () => {
    const redis = {
      get: vi.fn().mockResolvedValue("v"),
      set: vi.fn().mockResolvedValue("OK"),
      del: vi.fn().mockResolvedValue(1),
    };
    const backend = redisCacheBackend(redis, "p:");

    expect(await backend.get("k")).toBe("v");
    await backend.set("k", "v", 1500.7);
    await backend.del("k");

    expect(redis.get).toHaveBeenCalledWith("p:k");
    expect(redis.set).toHaveBeenCalledWith("p:k", "v", "PX", 1500);
    expect(redis.del).toHaveBeenCalledWith("p:k");
    cache = new CacheService<string>(1000);
  });
});
