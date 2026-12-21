import { PrismaClient, StreamStatus } from "@prisma/client";
import axios from "axios";
import { logger } from "../lib/logger";
import { stellarConfig } from "../lib/stellar";
import { eventBus } from "./eventBus";

/**
 * Stream reconciliation — the second half of the stream projection pipeline.
 *
 * `streamProjectionService.ts` builds the `Stream` projection (the `prisma.stream`
 * rows) from on-chain events. This service is deliberately kept separate from
 * that projection builder: it does not build or mutate the projection, it only
 * *reads* it and checks it against a second source of truth.
 *
 * What "divergence" means here: for each stream in a non-terminal status
 * (`CREATED` or `CLAIMED`), the projected balance is derived from the projection
 * row (`calculateProjectedBalance`: `0` once `CLAIMED`, otherwise `amount`), and
 * that value is compared against the balance read back from the chain
 * (`fetchOnChainBalance`, via Horizon contract events). A divergence is recorded
 * whenever the two disagree — i.e. the projection built by
 * `streamProjectionService.ts` no longer matches on-chain state. Divergences are
 * surfaced as `StreamDivergence` records and published on the eventBus as
 * `"stream.divergence_detected"` (consumed by `streamDivergenceAlerting.ts`).
 *
 * Deliberate exceptions to the "compare projection against chain" convention:
 * - Streams in terminal statuses (e.g. `CANCELLED`) are not queried at all, so
 *   they are never reconciled.
 * - When no on-chain balance can be resolved (`fetchOnChainBalance` returns
 *   `null`, e.g. no `factoryContractId` configured or the event lookup fails),
 *   the stream is skipped rather than reported as a divergence.
 * - The projection is never repaired here; reconciliation only detects and
 *   reports, leaving any correction to the projection builder.
 */

export interface StreamDivergence {
  streamId: number;
  creator: string;
  recipient: string;
  /** Name of the field that diverged, e.g. "balance" */
  field: string;
  projectedValue: string;
  onChainValue: string;
  divergenceType: "mismatch" | "missing_onchain" | "missing_projected";
  severity: "error" | "warning";
  timestamp: Date;
}

/** Payload published on the eventBus when reconciliation finds a divergence */
export interface StreamDivergenceDetectedPayload {
  streamId: number;
  field: string;
  onChainValue: string;
  projectedValue: string;
}

/** Structured record of a per-stream reconciliation failure */
export interface StreamReconciliationError {
  streamId: number | null;
  message: string;
}

export interface StreamReconciliationResult {
  totalStreams: number;
  streamsChecked: number;
  divergences: StreamDivergence[];
  /** Human-readable error strings (kept for backward compatibility) */
  errors: string[];
  /** Structured per-stream failure entries for programmatic consumers */
  errorDetails: StreamReconciliationError[];
  reconciliationTime: number;
  timestamp: Date;
}

export class StreamReconciliationService {
  private prisma: PrismaClient;
  private reconciliationIntervalMs: number;
  private lastReconciliation?: Date;
  private horizonUrl: string;
  private factoryContractId: string;

  constructor(
    prisma: PrismaClient,
    reconciliationIntervalMs: number = parseInt(
      process.env.STREAM_RECONCILIATION_INTERVAL_MS || "300000"
    ), // 5 minutes default
    config: { horizonUrl?: string; factoryContractId?: string } = {}
  ) {
    this.prisma = prisma;
    this.reconciliationIntervalMs = reconciliationIntervalMs;
    this.horizonUrl =
      config.horizonUrl ||
      process.env.STELLAR_HORIZON_URL ||
      stellarConfig.horizonUrl;
    this.factoryContractId =
      config.factoryContractId ||
      process.env.FACTORY_CONTRACT_ID ||
      stellarConfig.factoryContractId;
  }

  async reconcile(): Promise<StreamReconciliationResult> {
    const startTime = Date.now();
    logger.debug("Starting stream settlement reconciliation");

    const divergences: StreamDivergence[] = [];
    const errors: string[] = [];
    const errorDetails: StreamReconciliationError[] = [];

    try {
      const streams = await this.prisma.stream.findMany({
        where: {
          status: { in: [StreamStatus.CREATED, StreamStatus.CLAIMED] },
        },
        select: {
          streamId: true,
          creator: true,
          recipient: true,
          amount: true,
          claimedAt: true,
          status: true,
        },
      });

      const totalStreams = streams.length;
      let streamsChecked = 0;

      for (const stream of streams) {
        try {
          streamsChecked++;

          const projectedBalance = this.calculateProjectedBalance(stream);
          const onChainBalance = await this.fetchOnChainBalance(stream.streamId);

          if (
            onChainBalance !== null &&
            projectedBalance !== onChainBalance.toString()
          ) {
            const divergence: StreamDivergence = {
              streamId: stream.streamId,
              creator: stream.creator,
              recipient: stream.recipient,
              field: "balance",
              projectedValue: projectedBalance,
              onChainValue: onChainBalance.toString(),
              divergenceType: "mismatch",
              severity: "error",
              timestamp: new Date(),
            };
            divergences.push(divergence);

            const eventPayload: StreamDivergenceDetectedPayload = {
              streamId: divergence.streamId,
              field: divergence.field,
              onChainValue: divergence.onChainValue,
              projectedValue: divergence.projectedValue,
            };
            await eventBus.publish("stream.divergence_detected", eventPayload);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`Stream ${stream.streamId} check failed: ${msg}`);
          errorDetails.push({ streamId: stream.streamId, message: msg });
        }
      }

      this.lastReconciliation = new Date();

      if (divergences.length > 0) {
        logger.warn(
          `Found ${divergences.length} stream divergences during reconciliation`
        );
      }

      return {
        totalStreams,
        streamsChecked,
        divergences,
        errors,
        errorDetails,
        reconciliationTime: Date.now() - startTime,
        timestamp: new Date(),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`Reconciliation failed: ${msg}`);
      errors.push(`Reconciliation failed: ${msg}`);
      errorDetails.push({ streamId: null, message: msg });

      return {
        totalStreams: 0,
        streamsChecked: 0,
        divergences,
        errors,
        errorDetails,
        reconciliationTime: Date.now() - startTime,
        timestamp: new Date(),
      };
    }
  }

  private calculateProjectedBalance(stream: any): string {
    if (stream.status === StreamStatus.CLAIMED) {
      return "0";
    }
    return stream.amount.toString();
  }

  private async fetchOnChainBalance(streamId: number): Promise<bigint | null> {
    try {
      if (!this.factoryContractId) {
        return null;
      }

      const response = await axios.get(
        `${this.horizonUrl}/contracts/${this.factoryContractId}/events`,
        {
          params: {
            topic: `vlt_cr_v1,${streamId}`,
            limit: 10,
            order: "desc",
          },
          timeout: 10000,
        }
      );

      const records = response.data?._embedded?.records || [];
      if (records.length === 0) {
        // Fallback query across recent contract events to locate this stream
        const fallbackResponse = await axios.get(
          `${this.horizonUrl}/contracts/${this.factoryContractId}/events`,
          {
            params: {
              limit: 50,
              order: "desc",
            },
            timeout: 10000,
          }
        );
        const fallbackRecords = fallbackResponse.data?._embedded?.records || [];
        const matching = fallbackRecords.find(
          (r: any) =>
            r.topic?.[1] === String(streamId) ||
            r.value?.stream_id === streamId ||
            r.value?.streamId === streamId
        );
        if (matching) {
          return this.parseStreamBalanceFromEvent(matching);
        }
        return null;
      }

      return this.parseStreamBalanceFromEvent(records[0]);
    } catch (err) {
      logger.warn(
        `Failed to fetch on-chain balance for stream ${streamId}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      return null;
    }
  }

  private parseStreamBalanceFromEvent(event: any): bigint {
    const topic = event?.topic?.[0];
    if (
      topic === "vlt_cl_v1" ||
      topic === "vlt_cn_v1" ||
      topic === "strm_cl_v1" ||
      topic === "strm_cn_v1"
    ) {
      return BigInt(0);
    }
    const value = event?.value;
    if (value === undefined || value === null) {
      return BigInt(0);
    }
    if (typeof value === "object") {
      if (value.amount !== undefined) {
        return BigInt(value.amount);
      }
      if (Array.isArray(value) && value.length >= 3) {
        return BigInt(value[2]);
      }
    }
    return BigInt(value.toString());
  }

  getLastReconciliationTime(): Date | undefined {
    return this.lastReconciliation;
  }

  shouldReconcile(): boolean {
    if (!this.lastReconciliation) return true;
    return (
      Date.now() - this.lastReconciliation.getTime() >=
      this.reconciliationIntervalMs
    );
  }

  formatResults(result: StreamReconciliationResult): string {
    const lines: string[] = [];
    lines.push("═══════════════════════════════════════════════════════");
    lines.push("  Stream Settlement Reconciliation Results");
    lines.push("═══════════════════════════════════════════════════════");
    lines.push(`  Timestamp:        ${result.timestamp.toISOString()}`);
    lines.push(`  Duration:         ${result.reconciliationTime}ms`);
    lines.push(`  Total Streams:    ${result.totalStreams}`);
    lines.push(`  Checked:          ${result.streamsChecked}`);
    lines.push(`

/* … truncated 986 chars — edit only what you need near the top … */
