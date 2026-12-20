import { Request, Response, NextFunction } from "express";
import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import { Counter } from "prom-client";
import { register } from "../lib/metrics";
import { createRedisClient, getRedis } from "../lib/redis";
import { sendError } from "../utils/response";
import { ErrorCode } from "../lib/errors";

/**
 * What to do when Redis cannot be reached:
 *  - "open"   – allow the request without enforcement (default; availability first)
 *  - "closed" – reject with 503 + Retry-After (protection first)
 */
export type RedisFailureMode = "open" | "closed";

/**
 * Configuration for a rate limit rule.
 */
export interface RateLimitConfig {
  /** Time window in milliseconds */
  windowMs: number;
  /** Maximum requests allowed per window */
  max: number;
  /** Message sent when limit is exceeded */
  message?: string;
  /** Key prefix for Redis namespacing */
  keyPrefix?: string;
  /** Behaviour when Redis is unavailable. Defaults to RATE_LIMIT_REDIS_FAILURE_MODE, then "open". */
  redisFailureMode?: RedisFailureMode;
}

/**
 * Resolve the Redis failure mode from the environment. Unknown values fall
 * back to "open" so a typo never locks clients out.
 */
export function resolveRedisFailureMode(
  value: string | undefined = process.env.RATE_LIMIT_REDIS_FAILURE_MODE
): RedisFailureMode {
  return value?.trim().toLowerCase() === "closed" ? "closed" : "open";
}

export interface RateLimitState {
  limit: number;
  remaining: number;
  /** Seconds until the window resets */
  resetSeconds: number;
  windowMs: number;
}

/**
 * Write rate-limit headers (#2188).
 *
 * Standard (IETF draft-ietf-httpapi-ratelimit-headers):
 *   RateLimit-Limit     – configured maximum per window
 *   RateLimit-Remaining – requests left in the current window
 *   RateLimit-Reset     – seconds until the window resets
 *   RateLimit-Policy    – "<limit>;w=<window seconds>"
 *
 * Legacy (kept for existing clients):
 *   X-RateLimit-Limit / X-RateLimit-Remaining
 *   X-RateLimit-Reset   – Unix timestamp (seconds) when the window resets
 */
export function setRateLimitHeaders(res: Response, state: RateLimitState): void {
  const windowSeconds = Math.ceil(state.windowMs / 1000);

  res.setHeader("RateLimit-Limit", state.limit);
  res.setHeader("RateLimit-Remaining", state.remaining);
  res.setHeader("RateLimit-Reset", state.resetSeconds);
  res.setHeader("RateLimit-Policy", `${state.limit};w=${windowSeconds}`);

  res.setHeader("X-RateLimit-Limit", state.limit);
  res.setHeader("X-RateLimit-Remaining", state.remaining);
  res.setHeader("X-RateLimit-Reset", Math.floor(Date.now() / 1000) + state.resetSeconds);
}

// `createRedisClient` now lives in `../lib/redis` so other modules (e.g. the
// leaderboard sorted-set cache) can share the exact same client-creation
// convention. Re-exported here for backwards compatibility with existing
// imports of `middleware/rateLimiter`.
export { createRedisClient };

/**
 * Sliding-window counter using Redis ZADD / ZREMRANGEBYSCORE.
 *
 * Each request is recorded as a member with score = timestamp (ms). The member
 * itself is suffixed with a UUID so that two requests arriving in the same
 * millisecond never collide on the same sorted-set member (which would cause
 * ZADD to overwrite instead of insert and undercount the window).
 * Old entries outside the window are pruned on every check.
 * The key expires automatically after the window to avoid stale data.
 *
 * @returns number of requests in the current window (after recording this one)
 */
export async function incrementSlidingWindow(
  redis: Redis,
  key: string,
  windowMs: number
): Promise<number> {
  const now = Date.now();
  const windowStart = now - windowMs;
  const expireSeconds = Math.ceil(windowMs / 1000) + 1;

  // Atomic pipeline: prune old entries, add current, count, set TTL
  const pipeline = redis.pipeline();
  pipeline.zremrangebyscore(key, "-inf", windowStart);
  pipeline.zadd(key, now, `${now}-${randomUUID()}`);
  pipeline.zcard(key);
  pipeline.expire(key, expireSeconds);

  const results = await pipeline.exec();
  // zcard result is at index 2
  const count = (results?.[2]?.[1] as number) ?? 1;
  return count;
}

/**
 * Extracts the real client IP respecting proxy configuration.
 * Checks X-Forwarded-For, X-Real-IP, and falls back to direct connection.
 * Honors TRUSTED_PROXY_IPS environment variable (comma-separated).
 */
export function extractClientIP(req: Request): string {
  const trustedProxies = new Set(
    (process.env.TRUSTED_PROXY_IPS || "")
      .split(",")
      .map((ip) => ip.trim())
      .filter(Boolean)
  );

  const directIP = req.socket?.remoteAddress ?? req.ip ?? "unknown";

  // If no proxies are trusted, return direct connection IP
  if (trustedProxies.size === 0) {
    return directIP;
  }

  // If direct connection is not a trusted proxy, return it
  if (!trustedProxies.has(directIP)) {
    return directIP;
  }

  // Check X-Forwarded-For (rightmost IP is most recent proxy, leftmost is client)
  const xForwardedFor = req.headers["x-forwarded-for"];
  if (xForwardedFor) {
    const ips = Array.isArray(xForwardedFor)
      ? xForwardedFor[0].split(",")
      : xForwardedFor.split(",");
    const clientIP = ips[0]?.trim();
    if (clientIP) return clientIP;
  }

  // Check X-Real-IP as fallback
  const xRealIP = req.headers["x-real-ip"];
  if (xRealIP) {
    return Array.isArray(xRealIP) ? xRealIP[0] : xRealIP;
  }

  return directIP;
}

/**
 * Builds the rate-limit key for a request.
 * Uses authenticated wallet address when available, otherwise uses extracted IP.
 */
export function resolveKey(req: Request, prefix: string): string {
  const user = (req as any).user;
  if (user?.walletAddress) return `${prefix}:wallet:${user.walletAddress}`;
  const ip = extractClientIP(req);
  return `${prefix}:ip:${ip}`;
}

// ---------------------------------------------------------------------------
// Max-min fairness scheduler (issue #1378)
//
// The Redis sliding window above caps each key's own budget, but it doesn't
// protect keys from each other: under burst traffic, a single high-volume IP
// can still get every one of its requests serviced before a quiet IP sharing
// the same worker gets a turn, since both are simply allowed through as fast
// as Redis confirms they're under budget.
//
// This governor tracks aggregate request volume across all keys in a short
// rolling window. Once that aggregate exceeds configured capacity, any key
// consuming more than an equal (max-min) share of that capacity is delayed
// by a small, fixed penalty before being passed to `next()` — giving quieter
// keys a chance to be serviced first. A key is never delayed more than
// `MAX_CONSECUTIVE_PENALTIES` times in a row, so a persistently noisy key
// still can't starve itself out indefinitely once it backs off.
// ---------------------------------------------------------------------------

/** Rolling window (ms) used to measure aggregate load and per-key share. */
const FAIRNESS_WINDOW_MS = parseInt(
  process.env.RATE_LIMITER_FAIRNESS_WINDOW_MS || "1000"
);

/** Aggregate requests/window above which fairness enforcement kicks in. */
const FAIRNESS_CAPACITY = parseInt(
  process.env.RATE_LIMITER_FAIRNESS_CAPACITY || "50"
);

/** Delay (ms) applied to a request exceeding its fair share. Kept small so
 *  the median request — which is rarely over-share — sees ~0ms impact,
 *  comfortably under the 10ms median-latency budget. */
const FAIRNESS_PENALTY_MS = parseInt(
  process.env.RATE_LIMITER_FAIRNESS_PENALTY_MS || "5"
);

/** A key is never penalized more than this many times in a row. */
const MAX_CONSECUTIVE_PENALTIES = 3;

export const fairnessPenaltyCounter = new Counter({
  name: "rate_limiter_fairness_penalty_applied_total",
  help: "Requests delayed by the rate limiter's max-min fairness scheduler (rateLimiter.fairness_penalty_applied)",
  labelNames: ["key_prefix"],
  registers: [register],
});

interface FairnessWindow {
  windowStart: number;
  /** Requests observed this window, per key. */
  counts: Map<string, number>;
}

let fairnessWindow: FairnessWindow = { windowStart: Date.now(), counts: new Map() };

/** Consecutive times a key has been penalized; reset once it gets a pass. */
const consecutivePenalties = new Map<string, number>();

function rotateFairnessWindow(now: number): void {
  if (now - fairnessWindow.windowStart >= FAIRNESS_WINDOW_MS) {
    fairnessWindow = { windowStart: now, counts: new Map() };
  }
}

/**
 * Record this request against the current fairness window and decide
 * whether it should be delayed to protect other keys' fair share.
 *
 * Max-min fairness target: once aggregate load exceeds capacity, each active
 * key is entitled to at least `capacity / activeKeyCount` of it. A key over
 * that share is delayed — unless it's already been delayed
 * `MAX_CONSECUTIVE_PENALTIES` times in a row, in which case it gets a pass.
 */
export function applyFairness(key: string): { delayed: boolean; delayMs: number } {
  const now = Date.now();
  rotateFairnessWindow(now);

  const keyCount = (fairnessWindow.counts.get(key) ?? 0) + 1;
  fairnessWindow.counts.set(key, keyCount);

  const aggregate = Array.from(fairnessWindow.counts.values()).reduce(
    (sum, c) => sum + c,
    0
  );
  if (aggregate <= FAIRNESS_CAPACITY) {
    consecutivePenalties.delete(key);
    return { delayed: false, delayMs: 0 };
  }

  const fairShare = FAIRNESS_CAPACITY / fairnessWindow.counts.size;
  const priorPenalties = consecutivePenalties.get(key) ?? 0;

  if (keyCount > fairShare && priorPenalties < MAX_CONSECUTIVE_PENALTIES) {
    consecutivePenalties.set(key, priorPenalties + 1);
    return { delayed: true, delayMs: FAIRNESS_PENALTY_MS };
  }

  consecutivePenalties.delete(key);
  return { delayed: false, delayMs: 0 };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Test-only: reset fairness state so tests don't leak between files. */
export function resetFairnessStateForTests(): void {
  fairnessWindow = { windowStart: Date.now(), counts: new Map() };
  consecutivePenalties.clear();
}

/**
 * Creates an Express rate-limiting middleware backed by Redis.
 *
 * When Redis is unavailable the middleware fails open by default (allows the
 * request without quota headers) to avoid taking down the API due to a cache
 * outage. Set `redisFailureMode: "closed"` (or RATE_LIMIT_REDIS_FAILURE_MODE=closed)
 * to reject with 503 + Retry-After instead.
 *
 * Rate-limit headers are set on every enforced response — see
 * `setRateLimitHeaders`. A 429 also carries `Retry-After` (seconds).
 *
 * @param redis  Shared Redis client instance
 * @param config Rate-limit configuration
 */
export function createRateLimiter(redis: Redis, config: RateLimitConfig) {
  const {
    windowMs,
    max,
    message = "Too many requests, please try again later.",
    keyPrefix = "rl",
  } = config;
  const redisFailureMode = config.redisFailureMode ?? resolveRedisFailureMode();
  const windowSeconds = Math.max(1, Math.ceil(windowMs / 1000));

  return async function rateLimiterMiddleware(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    const key = resolveKey(req, keyPrefix);

    let count: number;
    try {
      count = await incrementSlidingWindow(redis, key, windowMs);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);

      if (redisFailureMode === "closed") {
        // Protection first: refuse the request rather than serve it unmetered.
        console.warn("[RateLimiter] Redis unavailable; rejecting request (fail-closed)", {
          error: reason,
          keyPrefix,
        });
        res.setHeader("Retry-After", windowSeconds);
        sendError(res, 503, "RATE_LIMIT_UNAVAILABLE", "Rate limiting is temporarily unavailable, please retry later.", {
          retryAfter: windowSeconds,
        });
        return;
      }

      // Redis unavailable — fail open, but make the degraded protection visible.
      // Quota headers are omitted because the remaining quota is unknown.
      console.warn("[RateLimiter] Redis unavailable; allowing request without rate-limit enforcement", {
        error: reason,
        keyPrefix,
      });
      next();
      return;
    }

    const remaining = Math.max(0, max - count);

    // A sliding window frees capacity gradually; the full window length is the
    // upper bound on when the quota is fully restored.
    setRateLimitHeaders(res, {
      limit: max,
      remaining,
      resetSeconds: windowSeconds,
      windowMs,
    });

    if (count > max) {
      res.setHeader("Retry-After", windowSeconds);
      sendError(res, 429, ErrorCode.RATE_LIMITED, message, {
        limit: max,
        windowMs,
        retryAfter: windowSeconds,
      });
      return;
    }

    const fairness = applyFairness(key);
    if (fairness.delayed) {
      fairnessPenaltyCounter.inc({ key_prefix: keyPrefix });
      await delay(fairness.delayMs);
    }

    next();
  };
}

// ---------------------------------------------------------------------------
// Pre-configured limiters (drop-in replacements for the express-rate-limit ones)
// ---------------------------------------------------------------------------

const WINDOW_MS = (() => {
  const parsed = parseInt(process.env.RATE_LIMIT_WINDOW_MS || "900000");
  if (!Number.isFinite(parsed)) {
    throw new Error(
      `Invalid RATE_LIMIT_WINDOW_MS: "${process.env.RATE_LIMIT_WINDOW_MS}" is not a valid integer`
    );
  }
  return parsed;
})();

const MAX_REQUESTS = (() => {
  const parsed = parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || "100");
  if (!Number.isFinite(parsed)) {
    throw new Error(
      `Invalid RATE_LIMIT_MAX_REQUESTS: "${process.env.RATE_LIMIT_MAX_REQUESTS}" is not a valid integer`
    );
  }
  return parsed;
})();

/**
 * Global rate limiter for all API endpoints.
 * 100 requests per 15-minute window per IP / wallet.
 */
export function globalRateLimiter(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  createRateLimiter(getRedis(), {
    windowMs: WINDOW_MS,
    max: MAX_REQUESTS,
    message: "Too many requests from this IP, please try again later.",
    keyPrefix: "rl:global",
  })(req, res, next);
}

/**
 * Stricter rate limiter for webhook subscription endpoints.
 * 20 requests per 15-minute window.
 */
export function webhookRateLimiter(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  createRateLimiter(getRedis(), {
    windowMs: WINDOW_MS,
    max: 20,
    message: "Too many webhook operations, please try again later.",
    keyPrefix: "rl:webhook",
  })(req, res, next);
}

/**
 * Per-user rate limiter for webhook subscription mutations (create/update/delete).
 * 10 requests per 15-minute window per authenticated user.
 * Requires authentication and only applies to wallet-based rate limiting.
 */
export function webhookUserRateLimiter(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const user = (req as any).user;
  if (!user?.walletAddress) {
    sendError(res, 401, ErrorCode.UNAUTHORIZED, "Authentication required");
    return;
  }

  createRateLimiter(getRedis(), {
    windowMs: WINDOW_MS,
    max: 10,
    message: "You have exceeded the rate limit for webhook mutations. Please try again later.",
    keyPrefix: "rl:webhook:user",
  })(req, res, next);
}
