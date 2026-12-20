import { createHash } from "crypto";
import { getTenantId } from "../lib/async-context";
import { logger } from "../lib/logger";

interface CacheEntry<T> {
  data: T;
  timestamp: number;
  /** How long (ms) the entry is considered fresh. */
  ttl: number;
  /**
   * Additional window (ms) after `ttl` during which the entry is stale but
   * may still be served while a background revalidation runs (#2202).
   */
  staleTtl: number;
  /**
   * Monotonic write sequence number. A refresh that started before this entry
   * was written must not overwrite it (#2575).
   */
  version: number;
}

interface CacheStats {
  hits: number;
  misses: number;
  size: number;
  /** Reads served from an entry inside its stale window. */
  staleHits: number;
  /** Background revalidations started. */
  revalidations: number;
  /** Background revalidations whose fetcher threw. */
  revalidationErrors: number;
  /** Entries dropped because the cache reached `maxEntries` (#2576). */
  evictions: number;
  /** Shared backend calls that failed or timed out (#2573). */
  backendErrors: number;
}

export type CacheEntryState = 'fresh' | 'stale' | 'missing';

export interface CacheSetOptions {
  /** Fresh TTL in ms; falls back to the cache's default TTL. */
  ttl?: number;
  /** Stale TTL in ms; falls back to the cache's default stale TTL. */
  staleTtl?: number;
}

export interface RevalidateResult<T> {
  data: T;
  /** `hit` = fresh, `stale` = served stale + revalidating, `miss` = fetched. */
  status: 'hit' | 'stale' | 'miss';
}

/**
 * Optional shared (cross-instance) store, e.g. Redis. It is only ever an
 * optimisation: every call is bounded by a timeout and any failure degrades
 * to the in-memory cache and the origin fetcher (#2573).
 */
export interface SharedCacheBackend {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
  del(key: string): Promise<void>;
}

/** The subset of an `ioredis` client used by {@link redisCacheBackend}. */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'PX', ttlMs: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

export function redisCacheBackend(
  redis: RedisLike,
  prefix: string = 'cache:'
): SharedCacheBackend {
  return {
    get: key => redis.get(`${prefix}${key}`),
    set: async (key, value, ttlMs) => {
      await redis.set(`${prefix}${key}`, value, 'PX', Math.max(1, Math.floor(ttlMs)));
    },
    del: async key => {
      await redis.del(`${prefix}${key}`);
    },
  };
}

export interface CacheServiceOptions {
  /**
   * Stellar network the cached records belong to. Part of every storage key so
   * records from different networks can never be served for one another.
   * Defaults to `STELLAR_NETWORK`, then `testnet` (#2574).
   */
  network?: string;
  /**
   * Maximum number of in-memory entries. When exceeded the least recently used
   * entry is evicted, which bounds memory however many distinct keys callers
   * (e.g. user-controlled filters) generate (#2576).
   */
  maxEntries?: number;
  /** Optional shared store consulted on a miss and written after a fetch. */
  backend?: SharedCacheBackend;
  /** Per-call budget for the shared backend, in ms (default 250). */
  backendTimeoutMs?: number;
  /** After a backend failure it is skipped for this long, in ms (default 5000). */
  backendCooldownMs?: number;
}

export const DEFAULT_MAX_CACHE_ENTRIES = 10_000;
export const MAX_CACHE_KEY_PART_LENGTH = 128;

const KEY_SEPARATOR = '\u0001';
const DEFAULT_BACKEND_TIMEOUT_MS = 250;
const DEFAULT_BACKEND_COOLDOWN_MS = 5_000;

/**
 * Keeps a user-controlled key fragment (a filter, an `include` set, an id) to
 * a bounded length: short values are kept verbatim, longer ones are replaced by
 * their SHA-256 digest so distinct inputs still map to distinct keys (#2576).
 */
export function boundCacheKeyPart(
  value: string,
  maxLength: number = MAX_CACHE_KEY_PART_LENGTH
): string {
  if (value.length <= maxLength) return value;
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

const emptyStats = (): CacheStats => ({
  hits: 0,
  misses: 0,
  size: 0,
  staleHits: 0,
  revalidations: 0,
  revalidationErrors: 0,
  evictions: 0,
  backendErrors: 0,
});

export class CacheService<T> {
  private cache: Map<string, CacheEntry<T>> = new Map();
  private stats: CacheStats = emptyStats();
  private cleanupInterval: NodeJS.Timeout | null = null;
  /** In-flight fetches keyed by cache key, so concurrent callers share one. */
  private inFlight: Map<string, Promise<T>> = new Map();
  /**
   * Bumped on invalidate so a fetch that started before an invalidation
   * does not write its (now outdated) result back into the cache.
   */
  private generations: Map<string, number> = new Map();
  private writeSeq = 0;

  private readonly network: string;
  private readonly maxEntries: number;
  private readonly backend: SharedCacheBackend | undefined;
  private readonly backendTimeoutMs: number;
  private readonly backendCooldownMs: number;
  private backendDownUntil = 0;

  constructor(
    private defaultTTL: number = 5 * 60 * 1000,
    private defaultStaleTTL: number = 0,
    options: CacheServiceOptions = {}
  ) {
    this.network = options.network || process.env.STELLAR_NETWORK || 'testnet';
    this.maxEntries =
      options.maxEntries !== undefined && options.maxEntries >= 1
        ? Math.floor(options.maxEntries)
        : DEFAULT_MAX_CACHE_ENTRIES;
    this.backend = options.backend;
    this.backendTimeoutMs = options.backendTimeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS;
    this.backendCooldownMs = options.backendCooldownMs ?? DEFAULT_BACKEND_COOLDOWN_MS;
    this.startCleanup();
  }

  /**
   * Storage key = `<network> <tenant> <key>`. The tenant comes from the current
   * request context, so one tenant's (or network's) records are never returned
   * to another (#2574). Pattern invalidation matches the caller's `key` part
   * across every scope, because the events that trigger it carry no tenant.
   */
  private storageKey(key: string): string {
    const tenant = getTenantId() ?? '';
    return [encodeURIComponent(this.network), encodeURIComponent(tenant), key].join(
      KEY_SEPARATOR
    );
  }

  private baseKey(storageKey: string): string {
    const first = storageKey.indexOf(KEY_SEPARATOR);
    const second = storageKey.indexOf(KEY_SEPARATOR, first + 1);
    return storageKey.slice(second + 1);
  }

  private stateOf(entry: CacheEntry<T>, now = Date.now()): CacheEntryState {
    const age = now - entry.timestamp;
    if (age <= entry.ttl) return 'fresh';
    if (age <= entry.ttl + entry.staleTtl) return 'stale';
    return 'missing';
  }

  /** Marks `key` as most recently used. */
  private touch(key: string, entry: CacheEntry<T>): void {
    this.cache.delete(key);
    this.cache.set(key, entry);
  }

  private store(key: string, data: T, options: CacheSetOptions): void {
    this.cache.delete(key);
    this.cache.set(key, {
      data,
      timestamp: Date.now(),
      ttl: options.ttl || this.defaultTTL,
      staleTtl: options.staleTtl ?? this.defaultStaleTTL,
      version: ++this.writeSeq,
    });
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
      this.stats.evictions++;
    }
    this.stats.size = this.cache.size;
  }

  /**
   * Returns the cached value while it is fresh or stale. Entries past their
   * stale window are evicted and count as a miss.
   */
  get(key: string): T | null {
    const storageKey = this.storageKey(key);
    const entry = this.cache.get(storageKey);
    if (!entry) {
      this.stats.misses++;
      return null;
    }

    const state = this.stateOf(entry);
    if (state === 'missing') {
      this.cache.delete(storageKey);
      this.stats.size = this.cache.size;
      this.stats.misses++;
      return null;
    }

    if (state === 'stale') {
      this.stats.staleHits++;
    } else {
      this.stats.hits++;
    }
    this.touch(storageKey, entry);
    return entry.data;
  }

  /** Freshness of a key without touching hit/miss stats. */
  getState(key: string): CacheEntryState {
    const entry = this.cache.get(this.storageKey(key));
    return entry ? this.stateOf(entry) : 'missing';
  }

  set(key: string, data: T, ttl?: number | CacheSetOptions): void {
    const options: CacheSetOptions =
      typeof ttl === 'number' ? { ttl } : ttl ?? {};
    this.store(this.storageKey(key), data, options);
  }

  /**
   * Stale-while-revalidate read (#2202).
   *
   * - fresh entry: returned immediately.
   * - stale entry: returned immediately and `fetcher` runs in the background
   *   to refresh it. A failing background fetch keeps the stale value.
   * - missing/expired: the shared backend (if any) is tried, then `fetcher` is
   *   awaited and its result cached.
   *
   * Concurrent calls for the same key share a single in-flight fetch.
   */
  async getOrRevalidate(
    key: string,
    fetcher: () => Promise<T>,
    options: CacheSetOptions = {}
  ): Promise<RevalidateResult<T>> {
    const storageKey = this.storageKey(key);
    const entry = this.cache.get(storageKey);
    const state = entry ? this.stateOf(entry) : 'missing';

    if (entry && state === 'fresh') {
      this.stats.hits++;
      this.touch(storageKey, entry);
      return { data: entry.data, status: 'hit' };
    }

    if (entry && state === 'stale') {
      this.stats.staleHits++;
      this.touch(storageKey, entry);
      if (!this.inFlight.has(storageKey)) {
        this.stats.revalidations++;
        // A revalidation must reach the origin: the shared copy may be the
        // very value that went stale.
        this.fetchAndStore(storageKey, fetcher, options, false).catch(() => {
          this.stats.revalidationErrors++;
        });
      }
      return { data: entry.data, status: 'stale' };
    }

    if (entry) {
      this.cache.delete(storageKey);
      this.stats.size = this.cache.size;
    }
    this.stats.misses++;
    const data = await this.fetchAndStore(storageKey, fetcher, options, true);
    return { data, status: 'miss' };
  }

  private fetchAndStore(
    key: string,
    fetcher: () => Promise<T>,
    options: CacheSetOptions,
    readShared: boolean
  ): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const generation = this.generations.get(key) ?? 0;
    // Version of whatever is cached when this fetch starts. If a newer value
    // has been written by the time the fetch resolves, it wins (#2575).
    const startVersion = this.cache.get(key)?.version ?? 0;
    const promise: Promise<T> = (async () => {
      try {
        const shared = readShared ? await this.readShared(key) : undefined;
        const data = shared ? shared.value : await fetcher();

        const current = this.cache.get(key);
        const superseded = current !== undefined && current.version > startVersion;
        if ((this.generations.get(key) ?? 0) === generation && !superseded) {
          this.store(key, data, options);
          if (!shared) void this.writeShared(key, data, options);
        }
        return data;
      } finally {
        // Only clear our own slot; an invalidation may have let a newer
        // fetch take over this key.
        if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
      }
      }
      return data;
    })();

    // Register the shared fetch before anything can settle it, and clear the
    // slot only once it has settled. A fetcher that throws synchronously
    // settles the promise immediately; clearing from inside the async body
    // would run before the slot was set and leave the rejected promise
    // coalescing every later miss for this key.
    this.inFlight.set(key, promise);
    const release = () => {
      // Only clear our own slot; an invalidation may have let a newer
      // fetch take over this key.
      if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
    };
    promise.then(release, release);
    return promise;
  }

  // -------------------------------------------------------------------------
  // Shared backend (best effort — never allowed to fail the caller, #2573)
  // -------------------------------------------------------------------------

  private sharedKey(storageKey: string): string {
    return storageKey.split(KEY_SEPARATOR).join(':');
  }

  private backendAvailable(): SharedCacheBackend | undefined {
    if (!this.backend) return undefined;
    return Date.now() < this.backendDownUntil ? undefined : this.backend;
  }

  private markBackendDown(error: unknown): void {
    this.stats.backendErrors++;
    const wasAvailable = Date.now() >= this.backendDownUntil;
    this.backendDownUntil = Date.now() + this.backendCooldownMs;
    if (wasAvailable) {
      logger.warn('Shared cache backend unavailable; continuing without it', {
        cooldownMs: this.backendCooldownMs,
        reason: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  private withBackendTimeout<R>(call: Promise<R>): Promise<R> {
    // The race below may settle first; make sure a late rejection is handled.
    call.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('cache backend timed out')),
        this.backendTimeoutMs
      );
    });
    return Promise.race([call, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  private async readShared(storageKey: string): Promise<{ value: T } | undefined> {
    const backend = this.backendAvailable();
    if (!backend) return undefined;

    let raw: string | null;
    try {
      raw = await this.withBackendTimeout(backend.get(this.sharedKey(storageKey)));
    } catch (error) {
      this.markBackendDown(error);
      return undefined;
    }
    if (raw === null) return undefined;

    try {
      return { value: JSON.parse(raw) as T };
    } catch {
      // A corrupt shared record is a miss, not a backend outage.
      return undefined;
    }
  }

  private async writeShared(
    storageKey: string,
    data: T,
    options: CacheSetOptions
  ): Promise<void> {
    const backend = this.backendAvailable();
    if (!backend) return;

    let raw: string | undefined;
    try {
      raw = JSON.stringify(data);
    } catch {
      return; // not serialisable: keep it in memory only
    }
    if (raw === undefined) return;

    try {
      await this.withBackendTimeout(
        backend.set(this.sharedKey(storageKey), raw, options.ttl || this.defaultTTL)
      );
    } catch (error) {
      this.markBackendDown(error);
    }
  }

  private async deleteShared(storageKey: string): Promise<void> {
    const backend = this.backendAvailable();
    if (!backend) return;
    try {
      await this.withBackendTimeout(backend.del(this.sharedKey(storageKey)));
    } catch (error) {
      this.markBackendDown(error);
    }
  }

  private bumpGeneration(key: string): void {
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    this.inFlight.delete(key);
  }

  /**
   * Drops `key` for the current network and tenant. The shared copy is removed
   * best-effort; if the backend is down it simply expires by TTL.
   */
  invalidate(key: string): void {
    const storageKey = this.storageKey(key);
    this.cache.delete(storageKey);
    this.bumpGeneration(storageKey);
    this.stats.size = this.cache.size;
    void this.deleteShared(storageKey);
  }

  /**
   * Drops every key whose caller-visible part matches `pattern`, across all
   * tenants and networks held by this instance. Only keys known to this
   * instance are removed from the shared backend.
   */
  invalidatePattern(pattern: RegExp): void {
    const keysToDelete = new Set<string>();
    this.cache.forEach((_, key) => {
      if (pattern.test(this.baseKey(key))) keysToDelete.add(key);
    });
    this.inFlight.forEach((_, key) => {
      if (pattern.test(this.baseKey(key))) keysToDelete.add(key);
    });
    keysToDelete.forEach(key => {
      this.cache.delete(key);
      this.bumpGeneration(key);
      void this.deleteShared(key);
    });
    this.stats.size = this.cache.size;
  }

  clear(): void {
    this.cache.clear();
    this.inFlight.clear();
    this.generations.clear();
    this.stats = emptyStats();
  }

  getStats(): CacheStats {
    return { ...this.stats };
  }

  private startCleanup(): void {
    this.cleanupInterval = setInterval(() => {
      const now = Date.now();
      const keysToDelete: string[] = [];
      this.cache.forEach((entry, key) => {
        if (this.stateOf(entry, now) === 'missing') keysToDelete.push(key);
      });
      keysToDelete.forEach(key => this.cache.delete(key));
      this.stats.size = this.cache.size;
    }, 60 * 1000);
    this.cleanupInterval.unref?.();
  }

  destroy(): void {
    if (this.cleanupInterval) clearInterval(this.cleanupInterval);
    this.clear();
  }
}

/**
 * Shape of a governance proposal as stored in the cache. The concrete
 * proposal model is not owned by this module, so the payload is kept
 * opaque (`unknown`) and narrowed by callers at the boundary.
 */
export type GovernanceProposal = unknown;

/** A cached list of governance proposals. */
export type GovernanceProposalList = GovernanceProposal[];

/** Upper bound on distinct proposal/list keys held at once (#2576). */
export const GOVERNANCE_CACHE_MAX_ENTRIES = 1_000;

export class GovernanceProposalCache {
  private cache: CacheService<GovernanceProposal | GovernanceProposalList>;

  constructor(ttl: number = 5 * 60 * 1000, options: CacheServiceOptions = {}) {
    this.cache = new CacheService(ttl, 0, {
      maxEntries: GOVERNANCE_CACHE_MAX_ENTRIES,
      ...options,
    });
  }

  getProposal(proposalId: string): GovernanceProposal | null {
    return this.cache.get(`proposal:${boundCacheKeyPart(proposalId)}`) ?? null;
  }

  setProposal(proposalId: string, proposal: GovernanceProposal): void {
    this.cache.set(`proposal:${boundCacheKeyPart(proposalId)}`, proposal);
  }

  getProposalsList(filter: string = 'all'): GovernanceProposalList | null {
    const list = this.cache.get(`proposals:list:${boundCacheKeyPart(filter)}`);
    return Array.isArray(list) ? list : null;
  }

  setProposalsList(
    proposals: GovernanceProposalList,
    filter: string = 'all'
  ): void {
    this.cache.set(`proposals:list:${boundCacheKeyPart(filter)}`, proposals);
  }

  invalidateProposal(proposalId: string): void {
    this.cache.invalidate(`proposal:${boundCacheKeyPart(proposalId)}`);
    this.invalidateAllLists();
  }

  invalidateAllLists(): void {
    this.cache.invalidatePattern(/^proposals:list:/);
  }

  getStats(): CacheStats {
    return this.cache.getStats();
  }

  clear(): void {
    this.cache.clear();
  }

  destroy(): void {
    this.cache.destroy();
  }
}
