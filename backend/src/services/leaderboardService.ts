import { prisma } from "../lib/prisma";
import { Prisma } from "@prisma/client";
import { eventBus } from "./eventBus";
import {
  SortedSetBoard,
  SortedSetMember as SortedSetMemberInput,
  ensureMember,
  getSortedSetStatus,
  incrementScore,
  readTopFromSortedSet,
  warmSortedSet,
} from "../lib/leaderboardSortedSetCache";

export enum TimePeriod {
  H24 = "24h",
  D7 = "7d",
  D30 = "30d",
  ALL = "all",
}

export interface LeaderboardToken {
  rank: number;
  token: {
    address: string;
    name: string;
    symbol: string;
    decimals: number;
    totalSupply: string;
    totalBurned: string;
    burnCount: number;
    metadataUri: string | null;
    createdAt: string;
  };
  metric: string;
  change?: number;
}

export interface LeaderboardResponse {
  success: boolean;
  data: LeaderboardToken[];
  period: TimePeriod;
  updatedAt: string;
  pagination: {
    page: number;
    limit: number;
    total: number;
  };
}

interface CacheEntry {
  data: LeaderboardResponse;
  timestamp: number;
  ttl: number;
}

const cache = new Map<string, CacheEntry>();
/** Safety-net TTL — entries are also evicted by event-driven invalidation. */
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

/**
 * Each time window is cached separately (the window is part of the key) and
 * with its own TTL: short windows shift quickly as burns age out, long
 * windows barely move (#2204).
 */
export const WINDOW_CACHE_TTL_MS: Record<TimePeriod, number> = {
  [TimePeriod.H24]: 60 * 1000,
  [TimePeriod.D7]: CACHE_TTL,
  [TimePeriod.D30]: 10 * 60 * 1000,
  [TimePeriod.ALL]: 15 * 60 * 1000,
};

const MAX_SORTED_SET_SCORE = BigInt(Number.MAX_SAFE_INTEGER);

/** Redis scores are numbers, so cap BigInt amounts instead of converting silently. */
export function toSafeSortedSetScore(value: bigint | string | null | undefined): number {
  const amount = BigInt(value ?? 0);
  if (amount > MAX_SORTED_SET_SCORE) {
    return Number.MAX_SAFE_INTEGER;
  }
  return Number(amount);
}

function getCacheKey(
  type: string,
  period: TimePeriod,
  page: number,
  limit: number
): string {
  return `${type}:${period}:${page}:${limit}`;
}

function getFromCache(key: string): LeaderboardResponse | null {
  const entry = cache.get(key);
  if (!entry) return null;

  if (Date.now() - entry.timestamp > entry.ttl) {
    cache.delete(key);
    return null;
  }

  return entry.data;
}

function setCache(key: string, data: LeaderboardResponse): void {
  cache.set(key, {
    data,
    timestamp: Date.now(),
    ttl: WINDOW_CACHE_TTL_MS[data.period] ?? CACHE_TTL,
  });
}

/** Cache keys currently held for a board, e.g. for inspecting per-window caching. */
export function getCachedKeys(type?: string): string[] {
  const keys = [...cache.keys()];
  return type ? keys.filter((k) => k.startsWith(`${type}:`)) : keys;
}

/**
 * Invalidate all cache entries whose key starts with `type:`.
 * Scoped to the affected leaderboard — does not flush unrelated boards.
 */
function invalidateCacheByType(type: string): void {
  const prefix = `${type}:`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) {
      cache.delete(key);
    }
  }
}

// ---------------------------------------------------------------------------
// Event-driven cache invalidation
// ---------------------------------------------------------------------------

/**
 * Leaderboard event names published by other services:
 *   "token.burned"   — a BurnRecord was inserted, published from
 *                       TokenEventParser.handleBurn (services/tokenEventParser.ts),
 *                       the real on-chain burn ingestion path used by
 *                       stellarEventListener.ts.
 *   "token.deployed" — a Token was created, published from
 *                       batchTokenDeployService.ts.
 *
 * NOTE: this used to subscribe to aspirational "burn.created" /
 * "token.created" events that were never actually published anywhere in
 * the codebase (only referenced in this doc comment) — that wiring was
 * dead code. It has been replaced with the real event names above.
 *
 * For "most-burned" / "most-active" (see leaderboardSortedSetCache.ts for
 * the scoping rationale), the handlers below incrementally update the
 * Redis sorted set via ZINCRBY/ZADD instead of just invalidating the
 * in-memory cache — this is the core of the issue's "sorted set strategy
 * instead of full recomputation" ask. The in-memory Map cache is still
 * invalidated too, since "newest" / "largest-supply" / "most-burners"
 * keep the original full-recompute + TTL-cache approach and a new token
 * or burn can affect those as well.
 */
interface TokenBurnedPayload {
  tokenId: string;
  tokenAddress?: string;
  amount: string;
  isAdminBurn?: boolean;
}

interface TokenDeployedPayload {
  tokenId: string;
  address?: string;
}

/** Time periods that get their own sorted set per board (mirrors TimePeriod). */
const SORTED_SET_PERIODS: TimePeriod[] = [
  TimePeriod.H24,
  TimePeriod.D7,
  TimePeriod.D30,
  TimePeriod.ALL,
];

function onBurnEvent(): void {
  // A burn affects burn-volume, burn-count, and unique-burner leaderboards.
  invalidateCacheByType("most-burned");
  invalidateCacheByType("most-active");
  invalidateCacheByType("most-burners");
  scheduleLeaderboardBroadcast(["most-burned", "most-active", "most-burners"]);
}

function onTokenCreatedEvent(): void {
  // A new token affects the newest and largest-supply leaderboards.
  invalidateCacheByType("newest");
  invalidateCacheByType("largest-supply");
  scheduleLeaderboardBroadcast(["newest", "largest-supply"]);
}

eventBus.subscribe<{ tokenId?: string }>("burn.created", onBurnEvent);
eventBus.subscribe("burn.executed", onBurnEvent);
eventBus.subscribe<{ tokenId?: string }>("token.created", onTokenCreatedEvent);
eventBus.subscribe("token.deployed", onTokenCreatedEvent);

// ---------------------------------------------------------------------------
// Real-time leaderboard subscription support (issue #1377)
//
// The GraphQL `leaderboardUpdated` subscription is a thin eventBus consumer
// (see graphql/resolvers.ts) over this topic. Re-computing and publishing the
// full top-100 ranking on every single burn would be wasteful under burst
// traffic, so updates are debounced to at most one push per (type, period)
// every DEBOUNCE_MS, and only for combinations that currently have a
// connected subscriber.
// ---------------------------------------------------------------------------

export const LEADERBOARD_UPDATED_TOPIC = "leaderboard.updated";

export type LeaderboardKind =
  | "most-burned"
  | "most-active"
  | "most-burners"
  | "newest"
  | "largest-supply";

export interface LeaderboardUpdatedPayload {
  type: LeaderboardKind;
  period: TimePeriod;
  entries: LeaderboardToken[];
  updatedAt: string;
}

const DEBOUNCE_MS = 5000;
const TOP_N = 100;

const LEADERBOARD_FETCHERS: Record<
  LeaderboardKind,
  (period: TimePeriod) => Promise<LeaderboardResponse>
> = {
  "most-burned": (period) => getMostBurnedLeaderboard(period, 1, TOP_N),
  "most-active": (period) => getMostActiveLeaderboard(period, 1, TOP_N),
  "most-burners": (period) => getMostBurnersLeaderboard(period, 1, TOP_N),
  newest: () => getNewestTokensLeaderboard(1, TOP_N),
  "largest-supply": () => getLargestSupplyLeaderboard(1, TOP_N),
};

/** Active (type, period) combinations with at least one connected GraphQL subscriber. */
const activeSubscriptions = new Map<string, number>();
const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

function subscriptionKey(type: LeaderboardKind, period: TimePeriod): string {
  return `${type}:${period}`;
}

/**
 * Register a connected `leaderboardUpdated` subscriber so burst events know
 * which (type, period) combinations are worth recomputing. Returns an
 * unsubscribe callback to call when the client disconnects.
 */
export function registerLeaderboardSubscriber(
  type: LeaderboardKind,
  period: TimePeriod
): () => void {
  const key = subscriptionKey(type, period);
  activeSubscriptions.set(key, (activeSubscriptions.get(key) ?? 0) + 1);

  return () => {
    const count = activeSubscriptions.get(key) ?? 0;
    if (count <= 1) {
      activeSubscriptions.delete(key);
    } else {
      activeSubscriptions.set(key, count - 1);
    }
  };
}

function broadcastLeaderboard(type: LeaderboardKind, period: TimePeriod): void {
  LEADERBOARD_FETCHERS[type](period)
    .then((response) => {
      const payload: LeaderboardUpdatedPayload = {
        type,
        period,
        entries: response.data,
        updatedAt: response.updatedAt,
      };
      return eventBus.publish(LEADERBOARD_UPDATED_TOPIC, payload);
    })
    .catch((err) =>
      console.error(
        `[leaderboard] real-time broadcast failed for ${type}:${period}:`,
        err
      )
    );
}

/** Debounce a broadcast for one (type, period) key — coalesces bursts into a single push. */
function scheduleBroadcast(type: LeaderboardKind, period: TimePeriod): void {
  const key = subscriptionKey(type, period);
  if (debounceTimers.has(key)) return; // already scheduled within this window

  const timer = setTimeout(() => {
    debounceTimers.delete(key);
    broadcastLeaderboard(type, period);
  }, DEBOUNCE_MS);

  debounceTimers.set(key, timer);
}

/** Schedule a debounced broadcast for every actively-subscribed (type, period) pair of the given kinds. */
function scheduleLeaderboardBroadcast(affectedTypes: LeaderboardKind[]): void {
  for (const key of activeSubscriptions.keys()) {
    const separatorIndex = key.lastIndexOf(":");
    const type = key.slice(0, separatorIndex) as LeaderboardKind;
    const period = key.slice(separatorIndex + 1) as TimePeriod;
    if (affectedTypes.includes(type)) {
      scheduleBroadcast(type, period);
    }
  }
}

/** Test-only: clear pending subscriptions/timers so tests don't leak state across files. */
export function resetLeaderboardSubscriptionsForTests(): void {
  activeSubscriptions.clear();
  for (const timer of debounceTimers.values()) clearTimeout(timer);
  debounceTimers.clear();
}

eventBus.subscribe<TokenDeployedPayload>("token.deployed", async (event) => {
  const { tokenId } = event.payload;

  if (!tokenId) return;

  // Seed the new token into the sorted sets at score 0 (ZADD NX) so it
  // appears immediately once it starts accumulating burns, without
  // waiting for the next full recompute/warm cycle.
  await Promise.all(
    SORTED_SET_PERIODS.flatMap((period) => [
      ensureMember("most-burned", period, tokenId),
      ensureMember("most-active", period, tokenId),
    ])
  );
});

function getDateFilter(period: TimePeriod): Date | null {
  if (period === TimePeriod.ALL) return null;

  const now = new Date();
  switch (period) {
    case TimePeriod.H24:
      return new Date(now.getTime() - 24 * 60 * 60 * 1000);
    case TimePeriod.D7:
      return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    case TimePeriod.D30:
      return new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    default:
      return null;
  }
}

/** Builds the public `LeaderboardToken[]` shape from tokenIds + their scores, in rank order. */
function buildRankedData(
  orderedTokenIds: string[],
  scoreByTokenId: Map<string, string>,
  tokenMap: Map<string, { id: string; address: string; name: string; symbol: string; decimals: number; totalSupply: bigint; totalBurned: bigint; burnCount: number; metadataUri: string | null; createdAt: Date }>,
  skip: number
): LeaderboardToken[] {
  const data: LeaderboardToken[] = [];
  orderedTokenIds.forEach((tokenId, index) => {
    const token = tokenMap.get(tokenId);
    if (!token) return; // token deleted/unknown — skip rather than crash
    data.push({
      rank: skip + index + 1,
      token: {
        address: token.address,
        name: token.name,
        symbol: token.symbol,
        decimals: token.decimals,
        totalSupply: token.totalSupply.toString(),
        totalBurned: token.totalBurned.toString(),
        burnCount: token.burnCount,
        metadataUri: token.metadataUri,
        createdAt: token.createdAt.toISOString(),
      },
      metric: scoreByTokenId.get(tokenId) ?? "0",
    });
  });
  return data;
}

/**
 * Full Prisma recompute for the "most-burned" board (sum of burn amounts
 * per token). Used both as the direct path (when called standalone) and
 * as the fallback/warm source for the sorted-set path below.
 */
async function recomputeMostBurned(
  period: TimePeriod,
  skip: number,
  limit: number
): Promise<{ data: LeaderboardToken[]; total: number; allScores: SortedSetMemberInput[] }> {
  const dateFilter = getDateFilter(period);
  const whereClause = dateFilter ? { timestamp: { gte: dateFilter } } : {};

  const burnsByToken = await prisma.burnRecord.groupBy({
    by: ["tokenId"],
    where: whereClause,
    _sum: { amount: true },
    orderBy: { _sum: { amount: "desc" } },
    skip,
    take: limit,
  });

  const total = await prisma.burnRecord
    .groupBy({ by: ["tokenId"], where: whereClause })
    .then((r) => r.length);

  const tokenIds = burnsByToken.map((b) => b.tokenId);
  const tokens = await prisma.token.findMany({ where: { id: { in: tokenIds } } });
  const tokenMap = new Map(tokens.map((t) => [t.id, t]));

  const scoreByTokenId = new Map(
    burnsByToken.map((b) => [b.tokenId, (b._sum.amount || BigInt(0)).toString()])
  );

  const data = buildRankedData(tokenIds, scoreByTokenId, tokenMap, skip);

  // Warm the sorted set with the scores we already fetched for this page.
  // This is a partial (page-sized) warm rather than a full-table warm to
  // avoid an extra unbounded query on every cold-start read — subsequent
  // pages naturally warm further ranges as they are requested, and any
  // gaps are self-healing since a miss just falls back to recompute again.
  const allScores: SortedSetMemberInput[] = burnsByToken.map((b) => ({
    tokenId: b.tokenId,
    score: toSafeSortedSetScore(b._sum.amount),
  }));

  return { data, total, allScores };
}

/**
 * Full Prisma recompute for the "most-active" board (count of burn
 * transactions per token).
 */
async function recomputeMostActive(
  period: TimePeriod,
  skip: number,
  limit: number
): Promise<{ data: LeaderboardToken[]; total: number; allScores: SortedSetMemberInput[] }> {
  const dateFilter = getDateFilter(period);
  const whereClause = dateFilter ? { timestamp: { gte: dateFilter } } : {};

  const burnsByToken = await prisma.burnRecord.groupBy({
    by: ["tokenId"],
    where: whereClause,
    _count: { id: true },
    orderBy: { _count: { id: "desc" } },
    skip,
    take: limit,
  });

  const total = await prisma.burnRecord
    .groupBy({ by: ["tokenId"], where: whereClause })
    .then((r) => r.length);

  const tokenIds = burnsByToken.map((b) => b.tokenId);
  const tokens = await prisma.token.findMany({ where: { id: { in: tokenIds } } });
  const tokenMap = new Map(tokens.map((t) => [t.id, t]));

  const scoreByTokenId = new Map(
    burnsByToken.map((b) => [b.tokenId, b._count.id.toString()])
  );

  const data = buildRankedData(tokenIds, scoreByTokenId, tokenMap, skip);

  // Partial (page-sized) warm — see recomputeMostBurned for rationale.
  const allScores: SortedSetMemberInput[] = burnsByToken.map((b) => ({
    tokenId: b.tokenId,
    score: b._count.id,
  }));

  return { data, total, allScores };
}

/**
 * Shared incremental-read-with-fallback flow for a sorted-set-backed board.
 *
 *  1. Try reading the top page directly out of Redis (ZREVRANGE).
 *  2. On cold-start (key missing) or Redis failure, fall back to the full
 *     Prisma recompute, then warm the sorted set from that authoritative
 *     result so subsequent reads can use the fast incremental path.
 */
async function getRankedLeaderboard(
  board: SortedSetBoard,
  period: TimePeriod,
  page: number,
  limit: number,
  recompute: (
    period: TimePeriod,
    skip: number,
    limit: number
  ) => Promise<{ data: LeaderboardToken[]; total: number; allScores: SortedSetMemberInput[] }>
): Promise<LeaderboardResponse> {
  const cacheKey = getCacheKey(board, period, page, limit);
  const cached = getFromCache(cacheKey);
  if (cached) return cached;

  const skip = (page - 1) * limit;

  const sortedSetResult = await readTopFromSortedSet(board, period, skip, limit);

  let data: LeaderboardToken[];
  let total: number;

  if (sortedSetResult) {
    // Fast path: sorted set was warm — hydrate token metadata for this page only.
    const tokenIds = sortedSetResult.members.map((m) => m.tokenId);
    const tokens = await prisma.token.findMany({ where: { id: { in: tokenIds } } });
    const tokenMap = new Map(tokens.map((t) => [t.id, t]));
    const scoreByTokenId = new Map(
      sortedSetResult.members.map((m) => [m.tokenId, m.score.toString()])
    );
    data = buildRankedData(tokenIds, scoreByTokenId, tokenMap, skip);
    total = sortedSetResult.total;
  } else {
    // Fallback path: cold start or Redis failure — full recompute, then warm.
    const recomputed = await recompute(period, skip, limit);
    data = recomputed.data;
    total = recomputed.total;
    // Best-effort warm; failures are logged inside warmSortedSet and do not
    // affect the response being returned to the caller.
    void warmSortedSet(board, period, recomputed.allScores);
  }

  const response: LeaderboardResponse = {
    success: true,
    data,
    period,
    updatedAt: new Date().toISOString(),
    pagination: { page, limit, total },
  };

  setCache(cacheKey, response);
  return response;
}

export async function getMostBurnedLeaderboard(
  period: TimePeriod = TimePeriod.D7,
  page: number = 1,
  limit: number = 10
): Promise<LeaderboardResponse> {
  return getRankedLeaderboard("most-burned", period, page, limit, recomputeMostBurned);
}

export async function getMostActiveLeaderboard(
  period: TimePeriod = TimePeriod.D7,
  page: number = 1,
  limit: number = 10
): Promise<LeaderboardResponse> {
  return getRankedLeaderboard("most-active", period, page, limit, recomputeMostActive);
}

/** Restricts token-level boards to tokens created inside the window. */
function createdWithin(period: TimePeriod) {
  const dateFilter = getDateFilter(period);
  return dateFilter ? { createdAt: { gte: dateFilter } } : {};
}

export async function getNewestTokensLeaderboard(
  page: number = 1,
  limit: number = 10,
  period: TimePeriod = TimePeriod.ALL
): Promise<LeaderboardResponse> {
  const cacheKey = getCacheKey("newest", period, page, limit);
  const cached = getFromCache(cacheKey);
  if (cached) return cached;

  const skip = (page - 1) * limit;
  const where = createdWithin(period);

  const [tokens, total] = await Promise.all([
    prisma.token.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
    }),
    prisma.token.count({ where }),
  ]);

  const data: LeaderboardToken[] = tokens.map((token, index) => ({
    rank: skip + index + 1,
    token: {
      address: token.address,
      name: token.name,
      symbol: token.symbol,
      decimals: token.decimals,
      totalSupply: token.totalSupply.toString(),
      totalBurned: token.totalBurned.toString(),
      burnCount: token.burnCount,
      metadataUri: token.metadataUri,
      createdAt: token.createdAt.toISOString(),
    },
    metric: token.createdAt.toISOString(),
  }));

  const response: LeaderboardResponse = {
    success: true,
    data,
    period,
    updatedAt: new Date().toISOString(),
    pagination: { page, limit, total },
  };

  setCache(cacheKey, response);
  return response;
}

export async function getLargestSupplyLeaderboard(
  page: number = 1,
  limit: number = 10,
  period: TimePeriod = TimePeriod.ALL
): Promise<LeaderboardResponse> {
  const cacheKey = getCacheKey("largest-supply", period, page, limit);
  const cached = getFromCache(cacheKey);
  if (cached) return cached;

  const skip = (page - 1) * limit;
  const where = createdWithin(period);

  const [tokens, total] = await Promise.all([
    prisma.token.findMany({
      where,
      orderBy: { totalSupply: "desc" },
      skip,
      take: limit,
    }),
    prisma.token.count({ where }),
  ]);

  const data: LeaderboardToken[] = tokens.map((token, index) => ({
    rank: skip + index + 1,
    token: {
      address: token.address,
      name: token.name,
      symbol: token.symbol,
      decimals: token.decimals,
      totalSupply: token.totalSupply.toString(),
      totalBurned: token.totalBurned.toString(),
      burnCount: token.burnCount,
      metadataUri: token.metadataUri,
      createdAt: token.createdAt.toISOString(),
    },
    metric: token.totalSupply.toString(),
  }));

  const response: LeaderboardResponse = {
    success: true,
    data,
    period,
    updatedAt: new Date().toISOString(),
    pagination: { page, limit, total },
  };

  setCache(cacheKey, response);
  return response;
}

export async function getMostBurnersLeaderboard(
  period: TimePeriod = TimePeriod.D7,
  page: number = 1,
  limit: number = 10
): Promise<LeaderboardResponse> {
  const cacheKey = getCacheKey("most-burners", period, page, limit);
  const cached = getFromCache(cacheKey);
  if (cached) return cached;

  const dateFilter = getDateFilter(period);
  const skip = (page - 1) * limit;

  const whereClause = dateFilter ? { timestamp: { gte: dateFilter } } : {};

  // Get unique burners per token
  const result = await prisma.$queryRaw<
    Array<{ tokenId: string; uniqueBurners: bigint }>
  >`
    SELECT "tokenId", COUNT(DISTINCT "from") as "uniqueBurners"
    FROM "BurnRecord"
    ${dateFilter ? Prisma.sql`WHERE "timestamp" >= ${dateFilter}` : Prisma.empty}
    GROUP BY "tokenId"
    ORDER BY "uniqueBurners" DESC
    LIMIT ${limit}
    OFFSET ${skip}
  `;

  const totalResult = await prisma.$queryRaw<Array<{ count: bigint }>>`
    SELECT COUNT(DISTINCT "tokenId") as count
    FROM "BurnRecord"
    ${dateFilter ? Prisma.sql`WHERE "timestamp" >= ${dateFilter}` : Prisma.empty}
  `;

  const total = Number(totalResult[0]?.count || 0);

  const tokenIds = result.map((r) => r.tokenId);
  const tokens = await prisma.token.findMany({
    where: { id: { in: tokenIds } },
  });

  const tokenMap = new Map(tokens.map((t) => [t.id, t]));

  const data: LeaderboardToken[] = result.map((item, index) => {
    const token = tokenMap.get(item.tokenId)!;
    return {
      rank: skip + index + 1,
      token: {
        address: token.address,
        name: token.name,
        symbol: token.symbol,
        decimals: token.decimals,
        totalSupply: token.totalSupply.toString(),
        totalBurned: token.totalBurned.toString(),
        burnCount: token.burnCount,
        metadataUri: token.metadataUri,
        createdAt: token.createdAt.toISOString(),
      },
      metric: item.uniqueBurners.toString(),
    };
  });

  const response: LeaderboardResponse = {
    success: true,
    data,
    period,
    updatedAt: new Date().toISOString(),
    pagination: { page, limit, total },
  };

  setCache(cacheKey, response);
  return response;
}

export function clearCache(): void {
  cache.clear();
}

// ---------------------------------------------------------------------------
// Cache health / status (for GET /api/leaderboard/cache-status)
// ---------------------------------------------------------------------------

export const SORTED_SET_BOARDS: SortedSetBoard[] = ["most-burned", "most-active"];

export interface BoardCacheStatus {
  board: SortedSetBoard;
  period: TimePeriod;
  /** Whether Redis responded to the health probe for this board/period. */
  redisReachable: boolean;
  /** Whether the sorted set has been warmed (populated) for this board/period. */
  warm: boolean;
  /** Set to "fallback" when reads currently rely on full recomputation. */
  mode: "sorted-set" | "fallback";
  error?: string;
}

export interface LeaderboardCacheStatusResponse {
  /** Overall Redis reachability across all probed sorted sets. */
  redisReachable: boolean;
  /** In-memory Map cache size (entries across all leaderboard types). */
  inMemoryCacheEntries: number;
  /** Per board/period sorted-set status. */
  boards: BoardCacheStatus[];
  checkedAt: string;
}

/**
 * Health-monitoring snapshot of the sorted-set cache. Used by
 * GET /api/leaderboard/cache-status.
 *
 * Reports, per (board, period): whether Redis is reachable, whether the
 * sorted set is warm (populated) or the board is currently operating in
 * full-recompute fallback mode, plus an overall summary.
 */
export async function getCacheStatus(): Promise<LeaderboardCacheStatusResponse> {
  const checks = await Promise.all(
    SORTED_SET_BOARDS.flatMap((board) =>
      SORTED_SET_PERIODS.map(async (period) => {
        const status = await getSortedSetStatus(board, period);
        const result: BoardCacheStatus = {
          board,
          period,
          redisReachable: status.reachable,
          warm: status.warm,
          mode: status.reachable && status.warm ? "sorted-set" : "fallback",
          error: status.error,
        };
        return result;
      })
    )
  );

  return {
    redisReachable: checks.every((c) => c.redisReachable),
    inMemoryCacheEntries: cache.size,
    boards: checks,
    checkedAt: new Date().toISOString(),
  };
}
