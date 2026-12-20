import axios, { AxiosError, AxiosRequestConfig, AxiosResponse } from "axios";
import { gzip } from "zlib";
import { promisify } from "util";
import Redis from "ioredis";
import {
  WebhookSubscription,
  WebhookPayload,
  WebhookEventType,
  WebhookEventData,
} from "../types/webhook";
import webhookService from "./webhookService";
import webhookDeadLetterService from "./webhookDeadLetterService";
import {
  IntegrationMetrics,
  webhookDeliveryLatency,
  MetricsCollector,
} from "../lib/metrics";
import { CircuitBreaker } from "../lib/circuitBreaker";
import { WorkerPool } from "../lib/WorkerPool";
import { getRequestId } from "../lib/async-context";
import { logger } from "../lib/logger";
import {
  createRedisClient,
  incrementSlidingWindow,
} from "../middleware/rateLimiter";
import { applyPayloadSizeLimit, getMaxPayloadBytes } from "./webhookPayloadLimit";
import { resolveCustomHeaders } from "./webhookCustomHeaders";
import tenantWebhookRateLimiter, {
  TenantWebhookRateLimiter,
} from "./tenantWebhookRateLimiter";

const gzipAsync = promisify(gzip);

/**
 * Read a positive integer from an environment variable.
 *
 * Parses with an explicit radix of 10 and validates the result. If the raw
 * value is missing, non-numeric, non-finite, or not strictly positive, the
 * provided default is returned and a warning is logged. The warning names the
 * variable but never echoes its raw value, so misconfigured secrets or
 * unexpected input are not leaked into logs.
 */
function envInt(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return defaultValue;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(
      JSON.stringify({
        event: "webhook.config.invalid",
        variable: name,
        fallback: defaultValue,
        message: "Invalid numeric value; using default",
      })
    );
    return defaultValue;
  }
  return parsed;
}

// Delivery tunables. Each falls back to its default (with a warning) when the
// env var is missing or not a positive integer, so a typo cannot silently
// disable timeouts or retries (e.g. by producing NaN).
const TIMEOUT_MS = envInt("WEBHOOK_TIMEOUT_MS", 5000);
const MAX_RETRIES = envInt("WEBHOOK_MAX_RETRIES", 3);
const RETRY_DELAY_MS = envInt("WEBHOOK_RETRY_DELAY_MS", 1000);

/**
 * POST a webhook with a hard deadline of TIMEOUT_MS.
 *
 * axios's `timeout` only bounds socket inactivity in Node, so an endpoint that
 * trickles bytes can keep a delivery open well past the configured timeout.
 * The AbortController cancels the in-flight request when the deadline expires.
 * The resulting error keeps axios's timeout wording so logs and dead-letter
 * records are unchanged.
 */
async function postWithDeadline(
  url: string,
  body: string | Buffer,
  config: AxiosRequestConfig
): Promise<AxiosResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await axios.post(url, body, {
      ...config,
      timeout: TIMEOUT_MS,
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) {
      throw Object.assign(new Error(`timeout of ${TIMEOUT_MS}ms exceeded`), {
        code: "ECONNABORTED",
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// Bounded concurrency for the delivery worker pool. Workers fan out up to
// this many deliveries at once; everything beyond that waits in the pool's
// internal queue, which is what provides back-pressure under high
// subscription counts instead of unbounded `Promise.allSettled` fan-out.
const DEFAULT_WORKER_CONCURRENCY = "10";

/**
 * Parse WEBHOOK_WORKER_CONCURRENCY, failing fast with an error that names the
 * misconfigured env var rather than letting WorkerPool throw a generic
 * "concurrency must be >= 1" error during module load.
 */
export function parseWorkerConcurrency(
  raw: string | undefined = process.env.WEBHOOK_WORKER_CONCURRENCY
): number {
  const value = (raw || DEFAULT_WORKER_CONCURRENCY).trim();
  const parsed = Number.parseInt(value, 10);
  if (!/^\d+$/.test(value) || !Number.isFinite(parsed) || parsed < 1) {
    throw new Error(
      `WEBHOOK_WORKER_CONCURRENCY must be a positive integer (got "${raw}")`
    );
  }
  return parsed;
}

// Per-tenant delivery rate limit, enforced inside each pool worker (not as
// HTTP middleware, since this code path is not a request handler). Both values
// fall back to their defaults (with a warning) when misconfigured.
const TENANT_RATE_LIMIT_WINDOW_MS = envInt(
  "WEBHOOK_TENANT_RATE_LIMIT_WINDOW_MS",
  60000
);
const TENANT_RATE_LIMIT_MAX = envInt("WEBHOOK_TENANT_RATE_LIMIT_MAX", 60);

interface DeliveryTask {
  subscription: WebhookSubscription;
  event: WebhookEventType;
  data: WebhookEventData;
  correlationId: string;
  /** Captured at trigger time — the worker may run outside the request's async context (#2186). */
  requestId?: string;
}

/**
 * Header names the delivery pipeline owns (signature metadata, correlation
 * and tracing IDs, and the body/encoding headers). Custom headers may never
 * set these, whatever casing they were stored with.
 */
const PIPELINE_OWNED_HEADERS = new Set([
  "x-webhook-signature",
  "x-webhook-event",
  "x-webhook-truncated",
  "x-correlation-id",
  "x-request-id",
  "x-tx-hash",
  "content-type",
  "content-encoding",
  "user-agent",
]);

/**
 * Remove any custom header that would collide with a pipeline-owned header
 * (case-insensitively). Defense in depth: stored rows are validated on write
 * and filtered by `resolveCustomHeaders`, but the delivery path must not
 * depend on that alone for signature integrity.
 */
export function stripPipelineOwnedHeaders(
  customHeaders: Record<string, string>
): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [name, value] of Object.entries(customHeaders)) {
    const lower = name.toLowerCase();
    if (PIPELINE_OWNED_HEADERS.has(lower) || lower.startsWith("x-webhook-")) {
      continue;
    }
    safe[name] = value;
  }
  return safe;
}

export interface WebhookDeliveryResult {
  success: boolean;
  statusCode: number | null;
  attempts: number;
  error: string | null;
}

export class WebhookDeliveryService {
  private circuitBreaker: CircuitBreaker;
  // Read at construction time so tests can override via process.env before new WebhookDeliveryService()
  private readonly compressionThresholdBytes: number;
  // Read at construction time for the same reason as compressionThresholdBytes.
  private readonly maxPayloadBytes: number;
  private readonly pool: WorkerPool<DeliveryTask>;
  // Lazily created so environments/tests without Redis never pay the
  // connection cost unless a delivery actually needs rate-limit checking.
  private rateLimitRedis: Redis | null = null;
  private readonly rateLimiter: TenantWebhookRateLimiter;

  constructor(rateLimiter: TenantWebhookRateLimiter = tenantWebhookRateLimiter) {
    this.rateLimiter = rateLimiter;
    // Circuit-breaker thresholds fall back to their defaults (with a warning)
    // when the env vars are missing or not positive integers.
    this.circuitBreaker = new CircuitBreaker({
      failureThreshold: envInt("WEBHOOK_CIRCUIT_BREAKER_FAILURE_THRESHOLD", 5),
      successThreshold: envInt("WEBHOOK_CIRCUIT_BREAKER_SUCCESS_THRESHOLD", 2),
      timeoutMs: envInt("WEBHOOK_CIRCUIT_BREAKER_TIMEOUT_MS", 60000),
    });
    // Payloads larger than this threshold (bytes) are gzip-compressed on
    // delivery. Falls back to 1024 (with a warning) when misconfigured.
    this.compressionThresholdBytes = envInt(
      "WEBHOOK_COMPRESSION_THRESHOLD_BYTES",
      1024
    );
    // Payloads larger than this (bytes) are truncated before delivery.
    this.maxPayloadBytes = getMaxPayloadBytes();
    this.pool = new WorkerPool<DeliveryTask>({
      concurrency: parseWorkerConcurrency(),
      worker: async (task) => {
        await this.deliverWebhook(
          task.subscription,
          task.event,
          task.data,
          task.correlationId,
          task.requestId
        );
      },
    });
  }

  /**
   * Trigger webhooks for an event
   */
  async triggerEvent(
    event: WebhookEventType,
    data: WebhookEventData,
    tokenAddress?: string,
    correlationId?: string
  ): Promise<void> {
    const subscriptions = await webhookService.findMatchingSubscriptions(
      event,
      tokenAddress
    );

    const cid = correlationId || `whk_${Date.now().toString(36)}`;
    const requestId = getRequestId();
    logger.info('webhook.trigger', {
      correlationId: cid,
      ...(requestId && { requestId }),
      webhookEvent: event,
      subscriptionCount: subscriptions.length,
    });

    // Deliver through the bounded worker pool. Concurrency is capped by
    // WEBHOOK_WORKER_CONCURRENCY; once every worker slot is busy, additional
    // enqueue() calls wait their turn rather than starting immediately —
    // this is the back-pressure mechanism for high subscription counts.
    this.reportPoolMetrics();
    const results = await Promise.allSettled(
      subscriptions.map((subscription) =>
        this.pool.enqueue({ subscription, event, data, correlationId: cid, requestId })
      )
    );
    // A rejected task means its terminal failure could not be recorded
    // (e.g. dead-letter write failed). Surface it to operators; the job is
    // never silently acknowledged.
    results.forEach((result, index) => {
      if (result.status === "rejected") {
        const reason = result.reason;
        logger.error('webhook.dispatch.unrecorded_failure', {
          correlationId: cid,
          subscriptionId: subscriptions[index].id,
          webhookEvent: event,
          error: reason instanceof Error ? reason.message : String(reason),
        });
      }
    });
    this.reportPoolMetrics();
  }

  /**
   * Publish current worker pool size / queue depth to Prometheus.
   */
  private reportPoolMetrics(): void {
    MetricsCollector.updateWebhookWorkerPool(
      this.pool.getConcurrency(),
      this.pool.getQueueDepth()
    );
  }

  /**
   * Enforce the per-tenant delivery rate limit for a subscription's owner.
   * Uses the same Redis-backed sliding-window limiter as the HTTP
   * middleware, but invoked directly since delivery happens outside of any
   * request/response cycle. Fails open (allows delivery) if Redis is
   * unavailable, matching the existing middleware's fail-open behavior —
   * a rate-limiter outage must not stop webhook delivery altogether.
   */
  /**
   * Tenant key for a subscription — see `tenantWebhookRateLimiter.ts` for why
   * `createdBy` is used until a real multi-tenant/organization concept exists.
   */
  private getTenantId(subscription: WebhookSubscription): string {
    return subscription.createdBy;
  }

  private async isWithinTenantRateLimit(tenantId: string): Promise<boolean> {
    // No Redis configured (e.g. local/test environments) — skip the check
    // rather than attempting a real network connection on every delivery.
    if (!process.env.REDIS_URL) {
      return true;
    }
    try {
      if (!this.rateLimitRedis) {
        this.rateLimitRedis = createRedisClient();
      }
      const count = await incrementSlidingWindow(
        this.rateLimitRedis,
        `rl:webhook:delivery:tenant:${tenantId}`,
        TENANT_RATE_LIMIT_WINDOW_MS
      );
      return count <= TENANT_RATE_LIMIT_MAX;
    } catch {
      return true;
    }
  }

  /**
   * Deliver webhook to a single subscription with circuit breaker and retry logic.
   *
   * ## Two-tier rate limiting design
   *
   * Every delivery passes through **two independent rate limiters applied in
   * sequence**. Understanding both is essential when tuning the related env
   * vars, especially in multi-instance deployments.
   *
   * ### Tier 1 — Redis sliding-window limiter (`isWithinTenantRateLimit`)
   *
   * - **What it protects against:** Bursty per-tenant delivery volume at the
   *   infrastructure level across the entire fleet. The window tracks how many
   *   deliveries a tenant has triggered within `WEBHOOK_TENANT_RATE_LIMIT_WINDOW_MS`
   *   (default 60 000 ms) and rejects deliveries that would exceed
   *   `WEBHOOK_TENANT_RATE_LIMIT_MAX` (default 60) within that window.
   * - **Failure mode — fail-open:** If Redis is unavailable (connection error,
   *   timeout, or `REDIS_URL` is not set) the check resolves `true`
   *   (allowed). A Redis outage therefore does **not** stop webhook delivery;
   *   it temporarily lifts this limiter only.
   * - **Multi-instance behavior:** The Redis key is shared across all running
   *   delivery-worker instances. Counts are global: 10 instances each firing
   *   6 deliveries/min for the same tenant all count toward the same window.
   *   This makes Tier 1 the authoritative cross-process bound.
   * - **Behavior on excess:** A single one-shot retry (after a brief back-off)
   *   is attempted before the delivery is skipped and logged as rate-limited.
   *   The delivery is **not** queued for later — it is dropped.
   *
   * ### Tier 2 — In-memory token-bucket limiter (`this.rateLimiter.acquire`)
   *
   * - **What it protects against:** Per-tenant delivery pacing within a single
   *   worker process. The bucket smooths out short bursts and prevents one
   *   active tenant from monopolizing outbound HTTP concurrency at the process
   *   level.
   * - **Failure mode — queue-not-drop:** `acquire()` never rejects. If the
   *   bucket is empty, the call suspends until a token refills. Deliveries are
   *   always eventually attempted; they are paced, not dropped.
   * - **Multi-instance caveat:** `TenantWebhookRateLimiter` is an in-memory
   *   `Map` (see `tenantWebhookRateLimiter.ts`). Each delivery-worker process
   *   maintains its own independent set of buckets. If N instances run in
   *   parallel, the effective throughput permitted by Tier 2 alone is
   *   `N × ratePerMinute`. Tier 1 (Redis) is therefore the cross-instance
   *   ceiling; Tier 2 is a per-process shaping layer beneath it.
   * - **Configuration:** `WEBHOOK_RATE_LIMIT_PER_MINUTE` (default 100) and
   *   `WEBHOOK_RATE_LIMIT_BURST` (default 20).
   *
   * ### Operator guidance — keeping the limits consistent
   *
   * To reason about effective limits:
   *
   * ```
   * Tier 1 Redis limit  : WEBHOOK_TENANT_RATE_LIMIT_MAX per WEBHOOK_TENANT_RATE_LIMIT_WINDOW_MS
   * Tier 2 bucket limit : WEBHOOK_RATE_LIMIT_PER_MINUTE (× number of worker instances)
   * ```
   *
   * - Set `WEBHOOK_TENANT_RATE_LIMIT_MAX` ≥ `WEBHOOK_RATE_LIMIT_PER_MINUTE × N` so
   *   that the Redis limit is the effective ceiling and the bucket limiter only
   *   shapes intra-process pacing. If the Redis limit is tighter than the
   *   per-process bucket, deliveries will be silently dropped at Tier 1 even
   *   though Tier 2 has capacity.
   * - If delivery workers are never run as more than one instance, the Tier 2
   *   config is the de-facto pacing control and the Redis limit acts as a
   *   safety ceiling — either configuration is valid as long as they are set
   *   consciously.
   *
   * @internal
   */
  async deliverWebhook(
    subscription: WebhookSubscription,
    event: WebhookEventType,
    data: WebhookEventData,
    correlationId?: string,
    requestId?: string
  ): Promise<WebhookDeliveryResult> {
    const cid = correlationId || `whk_${Date.now().toString(36)}`;
    const rid = requestId ?? getRequestId();

    // Per-tenant rate limit: the subscription owner (createdBy) is the
    // closest thing to a tenant id on this model. One slow retry-after-delay
    // is attempted before skipping, since a worker holding a pool slot for a
    // single delayed check is preferable to dropping the delivery outright.
    const tenantId = subscription.createdBy;
    if (!(await this.isWithinTenantRateLimit(tenantId))) {
      await this.delay(TENANT_RATE_LIMIT_WINDOW_MS / TENANT_RATE_LIMIT_MAX);
      if (!(await this.isWithinTenantRateLimit(tenantId))) {
        logger.warn('webhook.rate_limited', {
          correlationId: cid,
          subscriptionId: subscription.id,
          tenantId,
        });
        return { success: false, statusCode: null, attempts: 0, error: "Rate limited" };
      }
    }

    // Enforce the max payload size before signing so the signature covers
    // exactly what is delivered.
    const limited = applyPayloadSizeLimit(event, data, {
      maxBytes: this.maxPayloadBytes,
    });
    // Even the minimal truncated form can exceed the limit (e.g. a very small
    // WEBHOOK_MAX_PAYLOAD_BYTES). Refuse to send rather than deliver an
    // oversized body. Logs sizes only, never payload contents.
    if (!limited.withinLimit) {
      logger.error('webhook.payload_too_large', {
        correlationId: cid,
        subscriptionId: subscription.id,
        webhookEvent: event,
        originalSizeBytes: limited.originalSizeBytes,
        finalSizeBytes: limited.finalSizeBytes,
        maxSizeBytes: limited.maxSizeBytes,
      });
      return { success: false, statusCode: null, attempts: 0, error: "Payload exceeds size limit" };
    }
    if (limited.truncated) {
      logger.warn('webhook.payload_truncated', {
        correlationId: cid,
        subscriptionId: subscription.id,
        webhookEvent: event,
        originalSizeBytes: limited.originalSizeBytes,
        finalSizeBytes: limited.finalSizeBytes,
        maxSizeBytes: limited.maxSizeBytes,
        droppedFields: limited.droppedFields,
      });
    }

    const payload = webhookService.createPayload(
      event,
      limited.data,
      subscription.secret
    );

    // Attach correlation ID to payload headers (not body — body is signed)
    const extraHeaders: Record<string, string> = {
      'X-Correlation-Id': cid,
    };
    // Forward the originating request ID so receivers can join their logs to ours (#2186)
    if (rid) extraHeaders['X-Request-Id'] = rid;
    // Include originating tx hash if present in data
    const txHash = (data as unknown as Record<string, unknown>).transactionHash as string | undefined;
    if (txHash) extraHeaders['X-Tx-Hash'] = txHash;
    if (limited.truncated) extraHeaders['X-Webhook-Truncated'] = 'true';

    // Per-subscription custom headers (e.g. gateway auth). Spread first so
    // pipeline headers always take precedence.
    const customHeaders = stripPipelineOwnedHeaders(
      resolveCustomHeaders(subscription.customHeaders)
    );

    // Per-tenant token-bucket rate limiting gate — applied BEFORE any
    // outbound HTTP call. If the tenant is within budget this resolves
    // immediately; otherwise the delivery is queued (never dropped) and
    // resolves once a token refills (see TenantWebhookRateLimiter).
    await this.rateLimiter.acquire(tenantId);

    return this.circuitBreaker.execute(async (): Promise<WebhookDeliveryResult> => {
      let lastError: string | null = null;
      let statusCode: number | null = null;
      let success = false;
      let attempts = 0;
      const startMs = Date.now();

      const rawBody = JSON.stringify(payload);
      const useCompression = Buffer.byteLength(rawBody, "utf8") >= this.compressionThresholdBytes;
      let compressedBody: Buffer | null = null;
      if (useCompression) {
        compressedBody = await gzipAsync(rawBody) as Buffer;
      }

      // Track whether to fall back to uncompressed (e.g. after a 415 response)
      let compressionDisabled = false;

      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        attempts = attempt;
        try {
          logger.info('webhook.attempt', {
            correlationId: cid,
            url: subscription.url,
            attempt,
            maxRetries: MAX_RETRIES,
            compressed: useCompression && !compressionDisabled,
            ...(txHash && { txHash }),
          });

          const sendCompressed = useCompression && !compressionDisabled && compressedBody !== null;
          const requestBody = sendCompressed ? compressedBody : rawBody;
          const contentHeaders: Record<string, string> = sendCompressed
            ? { "Content-Type": "application/json", "Content-Encoding": "gzip" }
            : { "Content-Type": "application/json" };

          const response = await postWithDeadline(subscription.url, requestBody, {
            timeout: TIMEOUT_MS,
            // Never follow redirects: a redirect target would bypass the
            // destination check applied to the subscription URL. A 3xx
            // response is treated as a failed attempt (non-2xx).
            maxRedirects: 0,
            headers: {
              ...customHeaders,
              ...contentHeaders,
              "X-Webhook-Signature": payload.signature,
              "X-Webhook-Event": event,
              "User-Agent": "Nova-Launch-Webhook/1.0",
              ...extraHeaders,
            },
            validateStatus: (status) => status >= 200 && status < 300,
          });

          statusCode = response.status;
          success = true;
          lastError = null;

          logger.info('webhook.delivered', {
            correlationId: cid,
            url: subscription.url,
            statusCode,
            ...(txHash && { txHash }),
          });

          // Update last triggered timestamp
          await webhookService.updateLastTriggered(subscription.id);

          break; // Success, exit retry loop
        } catch (error) {
          const axiosError = error as AxiosError;
          statusCode = axiosError.response?.status || null;
          lastError = axiosError.message;

          logger.error('webhook.failed', {
            correlationId: cid,
            url: subscription.url,
            attempt,
            statusCode,
            error: lastError,
            ...(txHash && { txHash }),
          });

          // 415 Unsupported Media Type — consumer cannot accept encoded content;
          // disable compression and retry with the uncompressed body.
          if (statusCode === 415 && useCompression && !compressionDisabled) {
            compressionDisabled = true;
            continue;
          }

          // Other 4xx errors are non-retryable — stop immediately
          if (statusCode !== null && statusCode >= 400 && statusCode < 500) {
            break;
          }

          // Wait before retrying (exponential backoff)
          if (attempt < MAX_RETRIES) {
            await this.delay(RETRY_DELAY_MS * Math.pow(2, attempt - 1));
          }
        }
      }

      // Emit delivery metrics
      const durationMs = Date.now() - startMs;
      const retries = attempts - 1;
      const outcome = success ? 'success' : (attempts >= MAX_RETRIES ? 'exhausted' : 'failed');
      IntegrationMetrics.recordWebhookDelivery(event, outcome, durationMs, retries);

      // Observe end-to-end latency histogram with outcome and attempt count labels.
      webhookDeliveryLatency.observe(
        { outcome, attempt_count: String(attempts) },
        durationMs / 1000
      );

      // Log the delivery attempt
      await webhookService.logDelivery(
        subscription.id,
        event,
        payload,
        statusCode,
        success,
        attempts,
        lastError
      );

      // Route exhausted deliveries to dead-letter store. The record must be
      // persisted before this delivery is considered finished: if the write
      // fails, the error propagates so the queue job is not acknowledged and
      // the terminal failure is not silently lost.
      if (!success && attempts >= MAX_RETRIES) {
        try {
          const deadLetterId = await webhookDeadLetterService.storeDeadLetter(
            subscription.id,
            event,
            payload,
            statusCode,
            lastError,
            attempts
          );
          IntegrationMetrics.recordWebhookDeadLetter(event);
          logger.warn('webhook.deadletter', {
            correlationId: cid,
            deadLetterId,
            subscriptionId: subscription.id,
            attempts: MAX_RETRIES,
            ...(txHash && { txHash }),
          });
        } catch (dlError) {
          logger.error('webhook.deadletter.error', {
            correlationId: cid,
            subscriptionId: subscription.id,
            error: dlError instanceof Error ? dlError.message : String(dlError),
          });
          throw dlError;
        }
      } else if (!success) {
        logger.warn('webhook.failed', {
          correlationId: cid,
          subscriptionId: subscription.id,
          attempts,
          ...(txHash && { txHash }),
        });
      }

      return { success, statusCode, attempts, error: lastError };
    });
  }

  /**
   * Delay helper for retry logic
   */
  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Test webhook delivery (for testing endpoints)
   */
  async testWebhook(subscription: WebhookSubscription): Promise<boolean> {
    const testPayload = webhookService.createPayload(
      WebhookEventType.TOKEN_CREATED,
      {
        tokenAddress: "GTEST...",
        creator: "GTEST...",
        name: "Test Token",
        symbol: "TEST",
        decimals: 7,
        initialSupply: "1000000",
        transactionHash: "test-hash",
        ledger: 12345,
      },
      subscription.secret
    );

    try {
      const response = await postWithDeadline(subscription.url, JSON.stringify(testPayload), {
        timeout: TIMEOUT_MS,
        // Same redirect policy as deliverWebhook: redirect targets are never contacted.
        maxRedirects: 0,
        headers: {
          ...stripPipelineOwnedHeaders(resolveCustomHeaders(subscription.customHeaders)),
          "Content-Type": "application/json",
          "X-Webhook-Signature": testPayload.signature,
          "X-Webhook-Event": "test",
          "User-Agent": "Nova-Launch-Webhook/1.0",
        },
      });

      return response.status >= 200 && response.status < 300;
    } catch (error) {
      logger.error('webhook.test_failed', {
        subscriptionId: subscription.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }
}

export default new WebhookDeliveryService();
