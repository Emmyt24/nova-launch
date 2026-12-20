import axios from "axios";
import { randomUUID } from "crypto";
import { hostname } from "os";
import { Gauge, register } from "prom-client";
import { validateEnv } from "../config/env";
import { logger } from "../lib/logger";
import { LeaderElection, LEADER_LOCK_TTL_MS, LEADER_RENEW_INTERVAL_MS } from "../lib/leaderElection";
import { getRedis } from "../lib/redis";
import { WebhookEventType } from "../types/webhook";
import webhookDeliveryService from "./webhookDeliveryService";
import { PrismaClient } from "@prisma/client";
import { GovernanceEventParser } from "./governanceEventParser";
import governanceEventMapper from "./governanceEventMapper";
import { TokenEventParser, RawTokenEvent } from "./tokenEventParser";
import { FeeChangeEventParser } from "./feeChangeEventParser";
import { AllowlistEventParser } from "./allowlistEventParser";
import { EventCursorStore, parseLedgerFromCursor } from "./eventCursorStore";
import { StreamEventParser } from "./streamEventParser";
import { parseVaultCreatedEvent, parseVaultClaimedEvent, parseVaultCancelledEvent, parseVaultMetadataUpdatedEvent } from "./vaultEventParser";
import { decodeEvent, kindForTopic } from "./eventVersioning/decoderRegistry";
import {
  isRetryableError
} from "../stellar-service-integration/rate-limiter";
import { ListenerBackoffState, LISTENER_RECONNECT_CONFIG } from "./listenerBackoff";
import { IntegrationMetrics } from "../lib/metrics";
import { listenerLagTracker, ListenerLagTracker } from "../lib/metrics/listenerLagMetrics";
import { OutboundHttpClient } from "../lib/outboundHttpClient";
import {
  PROJECTION_LAG_THRESHOLDS,
  determineThresholdStatus,
  generateThresholdAlert,
  LagWindow,
  ProjectionLagMetrics,
  ThresholdAlert,
} from "../monitoring/metrics/projectionLagThresholds";

const _env = validateEnv();
const HORIZON_URL = _env.STELLAR_HORIZON_URL;
const FACTORY_CONTRACT_ID = _env.FACTORY_CONTRACT_ID;

const POLL_INTERVAL_MS = 5000;

/**
 * Minimum interval between chain head lookups used for the ledger lag
 * metrics. Configurable via LISTENER_HEAD_REFRESH_MS; defaults to 15s.
 */
const _rawHeadRefresh = parseInt(process.env.LISTENER_HEAD_REFRESH_MS ?? "15000", 10);
export const HEAD_REFRESH_INTERVAL_MS: number =
  Number.isFinite(_rawHeadRefresh) && _rawHeadRefresh >= 0 ? _rawHeadRefresh : 15000;

/**
 * Lag threshold (in ledgers) above which a reconnect logs a catch-up warning.
 * Missed ledgers are always replayed from the durable cursor, never skipped.
 * Configurable via MAX_CATCHUP_LEDGERS env var.
 * Falls back to 1000 when the env var is absent or malformed.
 */
const _rawMaxCatchup = parseInt(process.env.MAX_CATCHUP_LEDGERS ?? "1000", 10);
export const MAX_CATCHUP_LEDGERS: number = (Number.isFinite(_rawMaxCatchup) && _rawMaxCatchup > 0)
  ? _rawMaxCatchup
  : (() => {
      logger.warn("MAX_CATCHUP_LEDGERS env var is malformed — falling back to default", {
        rawValue: process.env.MAX_CATCHUP_LEDGERS,
        fallback: 1000,
      });
      return 1000;
    })();

/** Horizon rejects page sizes above this value for event endpoints. */
const HORIZON_MAX_PAGE_LIMIT = 200;
const DEFAULT_LISTENER_BATCH_SIZE = 100;

/**
 * Number of events requested per Horizon page. Each poll fetches at most one
 * page, so this bounds the work (DB writes and RPC calls) per iteration during
 * normal polling and catch-up. Configurable via LISTENER_BATCH_SIZE; values
 * above Horizon's maximum are clamped, and malformed or non-positive values
 * fall back to the default of 100.
 */
const _rawBatchSize = parseInt(process.env.LISTENER_BATCH_SIZE ?? String(DEFAULT_LISTENER_BATCH_SIZE), 10);
export const LISTENER_BATCH_SIZE: number = (() => {
  if (!Number.isFinite(_rawBatchSize) || _rawBatchSize <= 0) {
    logger.warn("LISTENER_BATCH_SIZE is malformed — falling back to default", {
      rawValue: process.env.LISTENER_BATCH_SIZE,
      fallback: DEFAULT_LISTENER_BATCH_SIZE,
    });
    return DEFAULT_LISTENER_BATCH_SIZE;
  }
  if (_rawBatchSize > HORIZON_MAX_PAGE_LIMIT) {
    logger.warn("LISTENER_BATCH_SIZE exceeds Horizon page limit — clamping", {
      rawValue: _rawBatchSize,
      clampedTo: HORIZON_MAX_PAGE_LIMIT,
    });
    return HORIZON_MAX_PAGE_LIMIT;
  }
  return _rawBatchSize;
})();

/** Prometheus gauge: how many ledgers behind the live ledger the cursor is. */
const cursorLagGauge = new Gauge({
  name: "listener_cursor_lag",
  help: "Number of ledgers the Stellar event listener cursor is behind the live ledger.",
  registers: [register],
});

const LAG_WINDOW_SIZE_MS = 60000;
const globalLagWindow = new LagWindow(LAG_WINDOW_SIZE_MS);
const eventKindLagWindows = new Map<string, LagWindow>();

/** Query parameters accepted by Horizon's contract events endpoint. */
export interface HorizonEventsQueryParams {
  limit: number;
  order: "asc" | "desc";
  cursor?: string;
}

export interface HorizonEventsResponse {
  data: { _embedded?: { records: StellarEvent[] } };
}

export interface HorizonTransport {
  /**
   * `signal` is aborted when the listener is asked to shut down so an
   * in-flight request is released instead of running to its timeout.
   */
  getEvents(url: string, params: HorizonEventsQueryParams, signal?: AbortSignal): Promise<HorizonEventsResponse>;
  /** Fetch the latest ledger sequence from Horizon. May return null on error. */
  getCurrentLedger?(url: string): Promise<number | null>;
}

// Per-call retry (3 attempts, jittered backoff, skips 4xx) and circuit
// breaker protection for the real Horizon HTTP transport. This is a
// separate, faster-reacting layer underneath `pollEvents()`'s own
// poll-loop-level backoff — it fails fast within a single poll iteration
// instead of always waiting for the outer loop to back off.
const horizonClient = new OutboundHttpClient({ serviceName: "horizon" });

export class DefaultHorizonTransport implements HorizonTransport {
  async getEvents(url: string, params: HorizonEventsQueryParams, signal?: AbortSignal): Promise<HorizonEventsResponse> {
    return horizonClient.execute(() => axios.get<HorizonEventsResponse["data"]>(url, { params, timeout: 30000, signal }));
  }

  async getCurrentLedger(horizonUrl: string): Promise<number | null> {
    try {
      const res = await axios.get(horizonUrl, { timeout: 10000 });
      return res.data?.core_latest_ledger ?? null;
    } catch {
      return null;
    }
  }
}

/**
 * Decoded payload carried in a Soroban contract event's `value` field.
 * Fields are optional because the shape depends on the event topic; every
 * access below is narrowed with optional chaining and `??`/`||` fallbacks,
 * matching the previous (untyped) runtime behaviour exactly.
 */
export interface StellarEventValue {
  from?: string;
  amount?: string | number | bigint;
  burner?: string;
  admin?: string;
  creator?: string;
  name?: string;
  symbol?: string;
  decimals?: number;
  initial_supply?: string | number | bigint;
  metadata_uri?: string;
  updated_by?: string;
}

interface StellarEvent {
  type: string;
  ledger: number;
  ledger_close_time: string;
  contract_id: string;
  id: string;
  paging_token: string;
  topic: string[];
  value: StellarEventValue;
  in_successful_contract_call: boolean;
  transaction_hash: string;
}

/**
 * Payload shape handed to the webhook delivery service. The base fields are
 * always present; per-event fields are populated depending on the event type.
 */
export interface WebhookEventData {
  transactionHash: string;
  ledger: number;
  tokenAddress?: string;
  from?: string;
  amount?: string;
  burner?: string;
  admin?: string;
  creator?: string;
  name?: string;
  symbol?: string;
  decimals?: number;
  initialSupply?: string;
  metadataUri?: string;
  updatedBy?: string;
}

export class StellarEventListener {
  private isRunning = false;
  private leaderStartInFlight = false;
  private lastCursor: string | null = null;
  private prisma: PrismaClient;
  private governanceParser: GovernanceEventParser;
  private tokenEventParser: TokenEventParser;
  private feeChangeEventParser: FeeChangeEventParser;
  private allowlistEventParser: AllowlistEventParser;
  private cursorStore: EventCursorStore;
  private streamEventParser: StreamEventParser;
  private recentLagMetrics: ProjectionLagMetrics[] = [];
  private lastAlertTime: Map<string, number> = new Map();
  private alertDebounceMs = 5000;
  private transport: HorizonTransport;

  /**
   * Distributed leader election — only the elected leader may run the
   * ingestion loop and advance the event cursor. Standby instances keep
   * this heartbeat running (hot) but never call `pollEvents()` while idle.
   */
  private leaderElection: LeaderElection;
  private electionStarted = false;
  private fencingToken: number | null = null;
  private lagTracker: ListenerLagTracker = listenerLagTracker;
  private lastHeadRefreshAt = 0;

  /**
   * Shutdown plumbing: `shutdownController` is aborted by `stop()` to release
   * the in-flight Horizon request and any pending wait, and `pollLoop` lets
   * `stop()` wait for the poll loop to actually exit before releasing the
   * cursor and leadership.
   */
  private shutdownController: AbortController | null = null;
  private pollLoop: Promise<void> | null = null;

  constructor(transport?: HorizonTransport) {
    this.prisma = new PrismaClient();
    this.governanceParser = new GovernanceEventParser(this.prisma);
    this.tokenEventParser = new TokenEventParser(this.prisma);
    this.feeChangeEventParser = new FeeChangeEventParser(this.prisma);
    this.allowlistEventParser = new AllowlistEventParser(this.prisma);
    this.cursorStore = new EventCursorStore(this.prisma);
    this.streamEventParser = new StreamEventParser(this.prisma);
    this.transport = transport || new DefaultHorizonTransport();
    this.leaderElection = new LeaderElection({
      redis: getRedis(),
      role: "stellar_event_listener",
      instanceId: `${hostname()}:${process.pid}:${randomUUID()}`,
      ttlMs: LEADER_LOCK_TTL_MS,
      renewIntervalMs: LEADER_RENEW_INTERVAL_MS,
      events: {
        onBecameLeader: (token) => this.onBecameLeader(token),
        onLostLeadership: (reason) => this.onLostLeadership(reason),
      },
    });
  }

  /** Test/tooling hook: allows injecting a LeaderElection instance without going through the constructor's Redis wiring. */
  setLeaderElection(leaderElection: LeaderElection): void {
    this.leaderElection = leaderElection;
  }

  setTransport(transport: HorizonTransport): void {
    this.transport = transport;
  }

  /**
   * Start contending for leadership. The ingestion loop only begins once
   * this instance is actually elected leader (see `onBecameLeader`) — an
   * instance that never wins the election stays hot (heartbeating) but
   * idle, exactly like every other standby.
   */
  async start(): Promise<void> {
    if (this.electionStarted) {
      logger.warn("Event listener election already started");
      return;
    }

    if (!FACTORY_CONTRACT_ID) {
      throw new Error(
        'FACTORY_CONTRACT_ID is empty — StellarEventListener cannot start. ' +
        'Set FACTORY_CONTRACT_ID to the deployed contract address for STELLAR_NETWORK="' +
        _env.STELLAR_NETWORK + '".',
      );
    }
    if (!/^C[A-Z2-7]{55}$/.test(FACTORY_CONTRACT_ID)) {
      throw new Error(
        `FACTORY_CONTRACT_ID is malformed: "${FACTORY_CONTRACT_ID}". ` +
        'Expected a 56-character Soroban contract ID starting with "C". ' +
        'Verify the address matches STELLAR_NETWORK="' + _env.STELLAR_NETWORK + '".',
      );
    }

    this.electionStarted = true;
    logger.info("Starting leader election heartbeat");
    await this.leaderElection.start();
  }

  /**
   * Called by the LeaderElection heartbeat when this instance wins (or
   * regains) leadership. Loads the durable cursor and starts ingestion.
   */
  private async onBecameLeader(fencingToken: number): Promise<void> {
    this.fencingToken = fencingToken;

    if (this.isRunning || this.leaderStartInFlight) {
      // Already ingesting (e.g. a renewal that the script reported as a
      // fresh acquisition due to a prior lease expiry/regrant), or another
      // start-up is still awaiting the cursor load. Starting a second poll
      // loop would process events concurrently and could rewind the cursor,
      // breaking ledger ordering.
      return;
    }

    this.leaderStartInFlight = true;
    try {
      // Load durable cursor before starting — resumes from last processed event
      this.lastCursor = await this.cursorStore.load();
      logger.info("Became leader, resuming from cursor", {
        fencingToken,
        cursor: this.lastCursor ?? "origin",
      });

      // If cursor is too far behind the live ledger, drop it and do a full catchup
      await this.applyCatchupPolicyIfNeeded();

      // Leadership was revoked while starting up — do not begin ingestion.
      if (this.fencingToken === null) {
        logger.warn("Lost leadership during startup — not starting ingestion");
        return;
      }

      this.isRunning = true;
      this.shutdownController = new AbortController();
    } finally {
      this.leaderStartInFlight = false;
    }

    // Start polling loop. The promise is tracked so `stop()` can wait for it;
    // a terminal failure is reported explicitly rather than left unhandled.
    this.pollLoop = this.pollEvents().catch((error) => {
      this.isRunning = false;
      logger.error("Event polling loop terminated", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /**
   * Called by the LeaderElection heartbeat when this instance loses (or
   * never had) leadership. Halts ingestion — the instance remains hot,
   * still heartbeating and ready to resume if it wins a future election.
   */
  private onLostLeadership(reason: string): void {
    if (this.isRunning) {
      logger.warn("Lost leadership — halting ingestion", { reason });
    }
    this.isRunning = false;
    this.fencingToken = null;
  }

  /**
   * Stop listening for events and release leadership (if held).
   */
  async stop(): Promise<void> {
    this.isRunning = false;
    this.electionStarted = false;

    // Release the in-flight Horizon request and any pending poll/backoff wait,
    // then wait for the loop to exit so nothing keeps using the cursor store
    // or the network after shutdown.
    this.shutdownController?.abort();
    const pollLoop = this.pollLoop;
    this.pollLoop = null;
    if (pollLoop) await pollLoop;
    this.shutdownController = null;

    // Persist the last processed cursor so a restart resumes exactly here.
    if (this.lastCursor) {
      try {
        await this.cursorStore.save(this.lastCursor);
      } catch (err) {
        logger.error("Failed to persist cursor on stop", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    await this.leaderElection.stop();
    logger.info("Stopping Stellar event listener");
  }

  /**
   * Poll for new events with bounded exponential backoff and jitter on failure.
   *
   * Backoff resets after LISTENER_RECONNECT_CONFIG.healthResetThreshold consecutive
   * successful polls to avoid permanently elevated delays after transient outages.
   */
  private async pollEvents(): Promise<void> {
    const backoff = new ListenerBackoffState(LISTENER_RECONNECT_CONFIG);

    while (this.isRunning) {
      try {
        await this.refreshChainHeadIfDue();
        await this.fetchAndProcessEvents();
        backoff.recordSuccess();
        await this.delay(POLL_INTERVAL_MS);
      } catch (error) {
        if (this.isShutdownRequested()) {
          // The failure is the request we aborted on shutdown — not an error.
          logger.info("Event polling stopped on shutdown request");
          break;
        }

        const isTransient = isRetryableError(error);

        logger.warn("Poll error", {
          transient: isTransient,
          error: error instanceof Error ? error.message : String(error),
        });

        if (isTransient) {
          const { delayMs, attempt } = backoff.recordFailure();

          if (attempt > LISTENER_RECONNECT_CONFIG.maxRetries) {
            logger.error("Max retries exhausted — surfacing terminal error", { attempt });
            throw new Error(`Max retries exhausted after ${attempt} attempts`);
          }

          if (attempt > 5) {
            logger.error("Consecutive failures — continuing with extended backoff", { attempt });
          }

          IntegrationMetrics.recordEventProcessed('reconnect', 'error');
          await this.delay(delayMs);
        } else {
          // Non-transient error: log and resume normal cadence without backoff
          logger.error("Non-retryable error (will continue)", {
            error: error instanceof Error ? error.message : String(error),
          });
          backoff.recordSuccess();
          await this.delay(POLL_INTERVAL_MS);
        }
      }
    }
  }

  /**
   * True only when this instance still holds the fencing token it was
   * granted. Returns false if the token was never granted or has been
   * superseded by a newer election.
   */
  private async isFencingTokenCurrent(): Promise<boolean> {
    if (this.fencingToken === null) return false;
    return this.leaderElection.validateFencingToken(this.fencingToken);
  }

  /** Stop ingestion after a fencing rejection; the instance stays on standby. */
  private haltAfterFencingRejection(): void {
    logger.error("Fencing-token rejected — refusing stale cursor write, halting ingestion");
    this.isRunning = false;
    this.fencingToken = null;
  }

  /**
   * Fetch and process new events from Horizon
   */
  private async fetchAndProcessEvents(): Promise<void> {
    const url = `${HORIZON_URL}/contracts/${FACTORY_CONTRACT_ID}/events`;
    const params: HorizonEventsQueryParams = {
      limit: LISTENER_BATCH_SIZE,
      order: "asc",
    };

    if (this.lastCursor) {
      params.cursor = this.lastCursor;
    }

    try {
      const response = await this.transport.getEvents(url, params, this.shutdownController?.signal);
      const events: StellarEvent[] = response.data._embedded?.records || [];

      if (events.length === 0) {
        return;
      }

      logger.info("Processing new events", { count: events.length });

      for (const event of events) {
        // Stop between events once shutdown is requested; everything already
        // processed has had its cursor saved, so a restart resumes here.
        if (this.isShutdownRequested()) return;

        // Every cursor write is gated on the fencing token still being
        // current. If a new leader has since been elected (this instance
        // was demoted but hasn't noticed — clock skew, slow GC, delayed
        // partition detection), the token check fails and we must not
        // advance the cursor with stale/duplicate progress.
        if (!(await this.isFencingTokenCurrent())) {
          this.haltAfterFencingRejection();
          return;
        }

        // Commit the cursor only after the event's projection writes have
        // succeeded. processEvent rethrows on failure, so a failed write leaves
        // the cursor on the previous event and the same event is retried on the
        // next poll instead of being skipped. The in-memory cursor is advanced
        // only after the durable save, so the two never diverge.
        await this.processEvent(event);
        // Re-check after processing: leadership can move while processEvent
        // is awaiting I/O. Writing the cursor from a demoted instance would
        // regress it behind the new leader's progress, so the new leader
        // would replay and re-process events already applied.
        if (!(await this.isFencingTokenCurrent())) {
          this.haltAfterFencingRejection();
          return;
        }

        await this.cursorStore.save(event.paging_token);
        this.lastCursor = event.paging_token;
        // Lag is derived from the ledger whose cursor was just committed.
        this.lagTracker.recordProcessedLedger(event.ledger);
        this.emitCursorLagMetric();
      }
    } catch (error) {
      if (axios.isAxiosError(error)) {
        const status = error.response?.status;
        if (status === 429) {
          logger.warn("Rate limited by Horizon API", { status });
          throw error;
        } else if (status && status >= 500) {
          logger.warn("Horizon API server error", { status });
          throw error;
        } else if (status && status >= 400 && status < 500) {
          logger.error("Horizon API client error", { status, error: error.message });
          throw error;
        }
      }

      logger.error("Error fetching events", {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * Process a single event — all routing goes through the decoder registry.
   */
  private async processEvent(event: StellarEvent): Promise<void> {
    try {
      // Calculate projection lag early - before any processing
      const lagMetrics = this.calculateProjectionLag(event);
      
      // Record lag metrics
      this.recordLagMetrics(lagMetrics);

      const normalized = decodeEvent(event);

      if (normalized.kind === 'unknown') {
        // Unsupported topic/version: skip the event (no projection write, cursor
        // still advances) but make it observable so operators can spot a
        // contract upgrade that the decoder registry does not cover yet.
        // Only the topic and ledger identifiers are logged — never the payload.
        logger.warn("Unsupported event version routed to recovery path", {
          topic: normalized.topic,
          eventId: event.id,
          ledger: event.ledger,
        });
        IntegrationMetrics.recordEventProcessed('unknown', 'unsupported');
        return;
      }

      const kind = normalized.kind;

      // ── Governance ──────────────────────────────────────────────────────
      if (kind.startsWith('proposal_') || kind === 'vote_cast') {
        // Still delegate to the existing mapper+parser for full Prisma projection
        const governanceEvent = governanceEventMapper.mapEvent(event);
        if (governanceEvent) {
          await this.governanceParser.parseEvent(governanceEvent);
        }
        IntegrationMetrics.recordIngestionLag(kind, event.ledger_close_time);
        IntegrationMetrics.recordEventProcessed(kind, 'success');
        return;
      }

      // ── Vault / Stream ──────────────────────────────────────────────────
      if (kind.startsWith('vault_')) {
        await this.processStreamOrVaultEvent(event);
        IntegrationMetrics.recordIngestionLag(kind, event.ledger_close_time);
        IntegrationMetrics.recordEventProcessed(kind, 'success');
        return;
      }

      // ── Fee parameter changes (versioned: carries old + new values) ─────
      if (kind === 'fee_updated' || kind === 'fee_change') {
        await this.feeChangeEventParser.parseEvent(normalized);
        IntegrationMetrics.recordIngestionLag(kind, event.ledger_close_time);
        IntegrationMetrics.recordEventProcessed(kind, 'success');
        return;
      }

      // ── Allowlist / whitelist mode ──────────────────────────────────────
      if (kind.startsWith('allowlist_') || kind === 'whitelist_mode_updated') {
        await this.allowlistEventParser.parseEvent(normalized);
        IntegrationMetrics.recordIngestionLag(kind, event.ledger_close_time);
        IntegrationMetrics.recordEventProcessed(kind, 'success');
        return;
      }

      // ── Token ───────────────────────────────────────────────────────────
      const rawTokenEvent = this.toRawTokenEvent(event);
      if (rawTokenEvent) {
        await this.tokenEventParser.parseEvent(rawTokenEvent);
      }

      // Webhook dispatch for token events
      const webhookType = this.kindToWebhookType(kind);
      if (webhookType) {
        const eventData = this.extractEventData(event, webhookType);
        if (eventData) {
          await webhookDeliveryService.triggerEvent(webhookType, eventData, eventData.tokenAddress ?? "");
        }
      }

      IntegrationMetrics.recordIngestionLag(kind, event.ledger_close_time);
      IntegrationMetrics.recordEventProcessed(kind, 'success');
    } catch (error) {
      logger.error("Error processing event", {
        error: error instanceof Error ? error.message : String(error),
        eventId: event.id,
        ledger: event.ledger,
      });
      const kind = kindForTopic(event.topic?.[0] ?? '') ?? 'unknown';
      IntegrationMetrics.recordEventProcessed(kind, 'error');
      // Rethrow so the caller does not commit this event's cursor.
      throw error;
    }
  }

  /** Map a normalized kind to a WebhookEventType, if applicable. */
  private kindToWebhookType(kind: string): WebhookEventType | null {
    switch (kind) {
      case 'token_burned':       return WebhookEventType.TOKEN_BURN_SELF;
      case 'token_admin_burned': return WebhookEventType.TOKEN_BURN_ADMIN;
      case 'token_created':      return WebhookEventType.TOKEN_CREATED;
      default:                   return null;
    }
  }

  /**
   * Parse event type from Stellar event (kept for extractEventData compatibility)
   * @deprecated Use kindToWebhookType with the decoder registry instead
   */
  private parseEventType(event: StellarEvent): WebhookEventType | null {
    return this.kindToWebhookType(kindForTopic(event.topic?.[0] ?? '') ?? '');
  }

  /**
   * Extract event data from Stellar event
   */
  private extractEventData(
    event: StellarEvent,
    eventType: WebhookEventType | null
  ): WebhookEventData {
    const baseData: WebhookEventData = {
      transactionHash: event.transaction_hash,
      ledger: event.ledger,
    };

    if (!eventType) {
      // Return base data for events without specific webhook types
      return baseData;
    }

    switch (eventType) {
      case WebhookEventType.TOKEN_BURN_SELF:
        return {
          ...baseData,
          tokenAddress: event.topic[1] || "",
          from: event.value?.from || "",
          amount: event.value?.amount?.toString() || "0",
          burner: event.value?.burner || event.value?.from || "",
        };

      case WebhookEventType.TOKEN_BURN_ADMIN:
        return {
          ...baseData,
          tokenAddress: event.topic[1] || "",
          from: event.value?.from || "",
          amount: event.value?.amount?.toString() || "0",
          admin: event.value?.admin || "",
        };

      case WebhookEventType.TOKEN_CREATED:
        return {
          ...baseData,
          tokenAddress: event.topic[1] || "",
          creator: event.value?.creator || "",
          name: event.value?.name || "",
          symbol: event.value?.symbol || "",
          decimals: event.value?.decimals || 7,
          initialSupply: event.value?.initial_supply?.toString() || "0",
        };

      case WebhookEventType.TOKEN_METADATA_UPDATED:
        return {
          ...baseData,
          tokenAddress: event.topic[1] || "",
          metadataUri: event.value?.metadata_uri || "",
          updatedBy: event.value?.updated_by || "",
        };

      default:
        return baseData;
    }
  }

  /**
   * Map a StellarEvent to a RawTokenEvent for projection, or null if not a token event.
   */
  private toRawTokenEvent(event: StellarEvent): RawTokenEvent | null {
    const topic0 = event.topic[0];
    const tokenAddress = event.topic[1] || "";

    switch (topic0) {
      case "tok_reg":
        return {
          type: "tok_reg",
          tokenAddress,
          transactionHash: event.transaction_hash,
          ledger: event.ledger,
          creator: event.value?.creator || "",
          name: event.value?.name || "",
          symbol: event.value?.symbol || "",
          decimals: event.value?.decimals ?? 7,
          initialSupply: event.value?.initial_supply?.toString() || "0",
        };
      case "tok_burn":
        return {
          type: "tok_burn",
          tokenAddress,
          transactionHash: event.transaction_hash,
          ledger: event.ledger,
          from: event.value?.from || "",
          amount: event.value?.amount?.toString() || "0",
          burner: event.value?.burner || event.value?.from || "",
        };
      case "adm_burn":
        return {
          type: "adm_burn",
          tokenAddress,
          transactionHash: event.transaction_hash,
          ledger: event.ledger,
          from: event.value?.from || "",
          amount: event.value?.amount?.toString() || "0",
          admin: event.value?.admin || "",
        };
      case "tok_meta":
        return {
          type: "tok_meta",
          tokenAddress,
          transactionHash: event.transaction_hash,
          ledger: event.ledger,
          metadataUri: event.value?.metadata_uri || "",
          updatedBy: event.value?.updated_by || "",
        };
      default:
        return null;
    }
  }

  /**
   * Check if event is a stream or vault event (registry-backed)
   */
  private isStreamOrVaultEvent(event: StellarEvent): boolean {
    const kind = kindForTopic(event.topic?.[0] ?? '');
    return kind?.startsWith('vault_') ?? false;
  }

  /**
   * Process stream or vault events
   */
  private async processStreamOrVaultEvent(event: StellarEvent): Promise<void> {
    const topic0 = event.topic[0];
    const timestamp = Math.floor(new Date(event.ledger_close_time).getTime() / 1000);

    switch (topic0) {
      case "vlt_cr_v1": {
        const parsed = parseVaultCreatedEvent(event, timestamp);
        if (parsed) {
          await this.streamEventParser.parseEvent({
            type: "created",
            streamId: parsed.streamId,
            creator: parsed.creator,
            recipient: parsed.recipient,
            amount: parsed.amount,
            hasMetadata: parsed.hasMetadata,
            txHash: event.transaction_hash,
            timestamp: new Date(timestamp * 1000),
          });
        }
        break;
      }
      case "vlt_cl_v1": {
        const parsed = parseVaultClaimedEvent(event, timestamp);
        if (parsed) {
          await this.streamEventParser.parseEvent({
            type: "claimed",
            streamId: parsed.streamId,
            recipient: parsed.recipient,
            amount: parsed.amount,
            txHash: event.transaction_hash,
            timestamp: new Date(timestamp * 1000),
          });
        }
        break;
      }
      case "vlt_cn_v1": {
        const parsed = parseVaultCancelledEvent(event, timestamp);
        if (parsed) {
          await this.streamEventParser.parseEvent({
            type: "cancelled",
            streamId: parsed.streamId,
            creator: parsed.canceller, // Mapping canceller to creator for event type compatibility
            refundAmount: parsed.remainingAmount,
            txHash: event.transaction_hash,
            timestamp: new Date(timestamp * 1000),
          });
        }
        break;
      }
      case "vlt_md_v1": {
        const parsed = parseVaultMetadataUpdatedEvent(event, timestamp);
        if (parsed) {
          await this.streamEventParser.parseEvent({
            type: "metadata_updated",
            streamId: parsed.streamId,
            updater: parsed.updater,
            hasMetadata: parsed.hasMetadata,
            txHash: event.transaction_hash,
            timestamp: new Date(timestamp * 1000),
          });
        }
        break;
      }
    }
  }

  /**
   * Calculate projection lag for an event
   * 
   * Lag = time_now - ledger_close_time
   * 
   * Context:
   * - ledger_close_time is when the transaction was confirmed on-chain
   * - Horizon typically has events 1-2 seconds after confirmation
   * - Our processing should be <5 seconds in normal operation
   * - 
   * Algorithm:
   * 1. Parse ledger_close_time from Stellar event
   * 2. Calculate milliseconds elapsed since close time
   * 3. Return measurement along with thresholds status
   */
  private calculateProjectionLag(event: StellarEvent): ProjectionLagMetrics {
    const processedAt = new Date();
    const ledgerCloseTime = new Date(event.ledger_close_time);
    const currentLagMs = processedAt.getTime() - ledgerCloseTime.getTime();

    const eventKind = kindForTopic(event.topic?.[0] ?? '') ?? 'unknown';

    // Get or create lag window for this event kind
    if (!eventKindLagWindows.has(eventKind)) {
      eventKindLagWindows.set(eventKind, new LagWindow(LAG_WINDOW_SIZE_MS));
    }
    const kindWindow = eventKindLagWindows.get(eventKind)!;

    // Record in both global and kind-specific windows
    globalLagWindow.record(currentLagMs);
    kindWindow.record(currentLagMs);

    const thresholdStatus = determineThresholdStatus(currentLagMs, eventKind);

    const metrics: ProjectionLagMetrics = {
      currentLag: currentLagMs,
      maxLagInWindow: kindWindow.getMaxLag(),
      averageLagInWindow: kindWindow.getAverageLag(),
      eventKind,
      ledgerCloseTime,
      processedAt,
      thresholdStatus,
    };

    return metrics;
  }

  /**
   * Record lag metrics locally and check for threshold violations
   */
  private recordLagMetrics(metrics: ProjectionLagMetrics): void {
    // Keep recent metrics for querying
    this.recentLagMetrics.push(metrics);
    if (this.recentLagMetrics.length > 1000) {
      this.recentLagMetrics.shift(); // Keep only recent measurements
    }

    // Log high lag events
    if (metrics.thresholdStatus === 'critical') {
      logger.error("Critical projection lag", {
        eventKind: metrics.eventKind,
        currentLagMs: metrics.currentLag,
        averageLagMs: Math.round(metrics.averageLagInWindow),
        maxLagMs: Math.round(metrics.maxLagInWindow),
      });
    } else if (metrics.thresholdStatus === 'warning') {
      logger.warn("Warning projection lag", {
        eventKind: metrics.eventKind,
        currentLagMs: metrics.currentLag,
        averageLagMs: Math.round(metrics.averageLagInWindow),
        maxLagMs: Math.round(metrics.maxLagInWindow),
      });
    }

    // Generate alert if threshold exceeded (with debouncing to reduce noise)
    const alert = generateThresholdAlert(
      metrics.currentLag,
      metrics.eventKind,
      metrics.ledgerCloseTime
    );

    if (alert) {
      const now = Date.now();
      const lastAlertTime = this.lastAlertTime.get(alert.eventKind) ?? 0;

      if (now - lastAlertTime > this.alertDebounceMs) {
        this.lastAlertTime.set(alert.eventKind, now);
        logger.error("Projection lag alert", {
          eventKind: alert.eventKind,
          message: alert.message,
        });
        // Could emit to monitoring service here
      }
    }
  }

  /**
   * Get current lag metrics for a specific event kind
   */
  getLagMetricsForKind(eventKind: string): {
    current?: number;
    average: number;
    max: number;
    count: number;
  } {
    const window = eventKindLagWindows.get(eventKind);
    if (!window) {
      return { average: 0, max: 0, count: 0 };
    }

    const recent = this.recentLagMetrics.find((m) => m.eventKind === eventKind);
    return {
      current: recent?.currentLag,
      average: window.getAverageLag(),
      max: window.getMaxLag(),
      count: window.getCount(),
    };
  }

  /**
   * Get global lag metrics across all event kinds
   */
  getGlobalLagMetrics(): {
    average: number;
    max: number;
    count: number;
    byKind: Record<string, { average: number; max: number }>;
  } {
    const byKind: Record<string, { average: number; max: number }> = {};

    for (const [kind, window] of eventKindLagWindows) {
      byKind[kind] = {
        average: window.getAverageLag(),
        max: window.getMaxLag(),
      };
    }

    return {
      average: globalLagWindow.getAverageLag(),
      max: globalLagWindow.getMaxLag(),
      count: globalLagWindow.getCount(),
      byKind,
    };
  }

  /**
   * Get recent lag metrics (for testing / debugging)
   */
  getRecentLagMetrics(count: number = 10): ProjectionLagMetrics[] {
    return this.recentLagMetrics.slice(-count);
  }

  /**
   * Measure how far the persisted cursor lags the live ledger on reconnect and
   * report it to the cursor_lag Prometheus gauge. The cursor is never discarded:
   * ledgers missed while disconnected are recovered by resuming from it.
   * Lag above MAX_CATCHUP_LEDGERS is logged as a warning only.
   */
  private async applyCatchupPolicyIfNeeded(): Promise<void> {
    if (!this.lastCursor) return;

    const currentLedger = await this.transport.getCurrentLedger?.(HORIZON_URL);
    if (currentLedger == null) return;

    this.lagTracker.recordChainHead(currentLedger);
    this.lastHeadRefreshAt = Date.now();
    const cursorLedger = parseLedgerFromCursor(this.lastCursor);
    if (cursorLedger !== null) this.lagTracker.recordProcessedLedger(cursorLedger);

    const lag = await this.cursorStore.getCursorLag(currentLedger);
    if (lag == null) return;

    cursorLagGauge.set(lag);
    logger.info("Cursor lag", { lag });

    if (lag > MAX_CATCHUP_LEDGERS) {
      // Keep the durable cursor: resetting it would silently skip every ledger
      // between the cursor and the tip. Polling replays the gap in bounded
      // LISTENER_BATCH_SIZE pages, so catch-up stays within DB/RPC capacity.
      logger.warn("Cursor lag exceeds MAX_CATCHUP_LEDGERS — replaying missed ledgers from durable cursor in bounded pages", {
        lag,
        maxCatchupLedgers: MAX_CATCHUP_LEDGERS,
        batchSize: LISTENER_BATCH_SIZE,
      });
    }
  }

  /**
   * Refresh the chain head used by the ledger lag metrics, at most once per
   * HEAD_REFRESH_INTERVAL_MS. Failures are counted but never interrupt polling.
   */
  private async refreshChainHeadIfDue(): Promise<void> {
    if (!this.transport.getCurrentLedger) return;
    const now = Date.now();
    if (this.lastHeadRefreshAt && now - this.lastHeadRefreshAt < HEAD_REFRESH_INTERVAL_MS) return;
    this.lastHeadRefreshAt = now;

    try {
      const head = await this.transport.getCurrentLedger(HORIZON_URL);
      if (head == null) {
        this.lagTracker.recordHeadFetchFailure();
        return;
      }
      this.lagTracker.recordChainHead(head);
      // The head moved even if no events arrived, so lag must be re-emitted.
      this.emitCursorLagMetric();
    } catch {
      this.lagTracker.recordHeadFetchFailure();
    }
  }

  /**
   * Current chain head vs processed ledger (for health checks / debugging).
   */
  getLedgerLag() {
    return this.lagTracker.snapshot();
  }

  /**
   * Emit the cursor_lag metric from committed ledger progress: the chain head
   * minus the ledger of the last event whose cursor was durably saved. Nothing
   * is emitted until both values are known.
   */
  private emitCursorLagMetric(): void {
    const { lag } = this.lagTracker.snapshot();
    if (lag !== null) cursorLagGauge.set(lag);
  }

  /**
   * Replay a recorded batch of Stellar events through the full ingestion pipeline.
   * Intended for integration tests and offline replay tooling — not for production polling.
   */
  async replayBatch(events: StellarEvent[]): Promise<{ processed: number; errors: number }> {
    let processed = 0;
    let errors = 0;
    for (const event of events) {
      try {
        await this.processEvent(event);
        processed++;
      } catch (err) {
        errors++;
        logger.error("replayBatch: error on event", {
          eventId: event.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { processed, errors };
  }

  private isShutdownRequested(): boolean {
    return this.shutdownController?.signal.aborted ?? false;
  }

  /**
   * Delay helper — the timer is cleared as soon as shutdown is requested so a
   * stopping listener never waits out (or leaks) a pending poll interval.
   */
  private delay(ms: number): Promise<void> {
    const signal = this.shutdownController?.signal;
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export default new StellarEventListener();
