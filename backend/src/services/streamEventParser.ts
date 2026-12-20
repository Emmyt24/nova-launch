import { Prisma, PrismaClient, StreamStatus, StreamWithdrawalType } from '@prisma/client';
import { StreamCreatedEvent, StreamClaimedEvent, StreamCancelledEvent, StreamMetadataUpdatedEvent } from '../types/stream';

/**
 * @file streamEventParser.ts
 *
 * Parses on-chain stream lifecycle events (created / claimed / cancelled /
 * metadata_updated) and projects them into the `Stream` Prisma model.
 *
 * ## Relationship to off-chain stream metadata
 *
 * There is a **second, similarly-named concept** in this codebase:
 * `PaymentStreamMetadata` (managed by `streamMetadataService.ts`). It is
 * entirely separate from the `Stream` projection built here:
 *
 * - **This file** (`streamEventParser.ts`) maintains the **on-chain stream
 *   projection** — financial terms (amount, creator, recipient, status) derived
 *   from contract events. The `streamId` here is the token-factory contract's
 *   streaming-module stream id.
 *
 * - **`streamMetadataService.ts`** manages **off-chain, descriptive metadata**
 *   (title, description, tags) for the same streams, stored in the
 *   `PaymentStreamMetadata` Prisma model. It is a distinct feature from this
 *   Vaults ingestion pipeline and must not be confused with it.
 *
 * See `streamMetadataService.ts` for a full explanation of the distinction and
 * the authorization model for off-chain metadata updates.
 *
 * ## Terminal state
 *
 * `CANCELLED` is terminal. Once a stream is cancelled, a `claimed` or repeated
 * `cancelled` event that arrives later does not change the `Stream` row
 * (status, `claimedAt`, `cancelledAt` stay as they were). Withdrawal records
 * are still written idempotently keyed by `txHash`, so replays are safe.
 * `CLAIMED` is not terminal because partial claims are valid.
 */

type ReplayableStreamEvent =
  | StreamCreatedEvent
  | StreamClaimedEvent
  | StreamCancelledEvent
  | StreamMetadataUpdatedEvent;

function compareStrings(a: string, b: string): number {
  // Code-unit comparison (not localeCompare) so the order is locale-independent.
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Total order for replaying events: timestamp first, then txHash, event type
 * and streamId as tie-breakers. Two events are only considered equal when all
 * four fields match, so the resulting order never depends on input order.
 */
function compareStreamEventsForReplay(a: ReplayableStreamEvent, b: ReplayableStreamEvent): number {
  const byTime = a.timestamp.getTime() - b.timestamp.getTime();
  if (byTime !== 0) return byTime;
  const byHash = compareStrings(a.txHash, b.txHash);
  if (byHash !== 0) return byHash;
  const byType = compareStrings(a.type, b.type);
  if (byType !== 0) return byType;
  return a.streamId - b.streamId;
}

/**
 * Convert an on-chain amount into a BigInt, rejecting anything that is not an
 * unsigned decimal integer string. Throws before any database write so that a
 * malformed event cannot leave a partially-applied projection behind.
 *
 * The error message names the field only; the raw amount is not echoed back.
 */
export function parseStreamAmount(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new Error(`Invalid stream event amount: ${field} must be an unsigned integer string`);
  }
  return BigInt(value);
}

/**
 * Maximum number of events accepted by `processEventsInChronologicalOrder` in
 * a single call. Larger batches are rejected before sorting or persisting, so
 * an oversized input cannot force unbounded memory use or a long write burst.
 */
export const MAX_CHRONOLOGICAL_BATCH_SIZE = 1000;

/**
 * Prisma error code for a unique-constraint violation.
 */
const UNIQUE_CONSTRAINT_CODE = 'P2002';

/**
 * `upsert` is not atomic: when two parsers race on the same event, both can
 * find no row and both attempt the insert, and the loser fails with P2002. The
 * unique key guarantees the row exists, so that conflict means the event was
 * already applied by a concurrent parser and must not be applied again.
 */
function isAlreadyAppliedConflict(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === UNIQUE_CONSTRAINT_CODE;
}

export class StreamEventParser {
  constructor(private prisma: PrismaClient) {}

  async parseCreatedEvent(event: StreamCreatedEvent): Promise<void> {
    const amount = parseStreamAmount(event.amount, 'amount');
    try {
      await this.prisma.stream.upsert({
        where: { streamId: event.streamId },
        create: {
          streamId: event.streamId,
          creator: event.creator,
          recipient: event.recipient,
          amount,
          metadata: event.metadata,
          status: StreamStatus.CREATED,
          txHash: event.txHash,
          createdAt: event.timestamp,
        },
        update: {}, // no-op on replay — creation fields are immutable
      });
    } catch (err) {
      // A concurrent parser created the same stream first; nothing left to apply.
      if (!isAlreadyAppliedConflict(err)) throw err;
    }
  }

  /**
   * Returns the stream's current status, or `null` if no projection row exists.
   */
  private async findStreamStatus(
    db: Prisma.TransactionClient | PrismaClient,
    streamId: number
  ): Promise<StreamStatus | null> {
    const stream = await db.stream.findUnique({
      where: { streamId },
      select: { status: true },
    });
    return stream?.status ?? null;
  }

  async parseClaimedEvent(event: StreamClaimedEvent): Promise<void> {
    const amount = parseStreamAmount(event.amount, 'amount');
    // Status update and withdrawal record commit atomically: if either fails,
    // both roll back so the projection never shows a claim without its withdrawal.
    await this.prisma.$transaction(async (tx) => {
      // CANCELLED is terminal: a stale claim arriving after cancellation must not
      // move the stream back to CLAIMED or overwrite its terminal fields.
      const isTerminal = (await this.findStreamStatus(tx, event.streamId)) === StreamStatus.CANCELLED;
      if (!isTerminal) {
        await tx.stream.update({
          where: { streamId: event.streamId },
          data: {
            status: StreamStatus.CLAIMED,
            claimedAt: event.timestamp,
          },
        });
      }
      await this.recordWithdrawal(tx, {
        streamId: event.streamId,
        transactionType: StreamWithdrawalType.CLAIMED,
        amount,
        recipient: event.recipient,
        txHash: event.txHash,
        timestamp: event.timestamp,
      });
    });
  }

  /**
   * Project a cancellation. Repeated cancellations (replays or duplicate
   * deliveries) are idempotent: the stream stays CANCELLED, `cancelledAt`
   * holds the earliest observed cancellation timestamp, and the refund is
   * recorded only once (by the first cancellation).
   */
  async parseCancelledEvent(event: StreamCancelledEvent): Promise<void> {
    const amount = parseStreamAmount(event.refundAmount, 'refundAmount');
    // Status update and refund record commit in one transaction (see parseClaimedEvent).
    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.stream.findUnique({
        where: { streamId: event.streamId },
        select: { status: true, cancelledAt: true },
      });

      if (existing?.status === StreamStatus.CANCELLED) {
        if (!existing.cancelledAt || event.timestamp < existing.cancelledAt) {
          await tx.stream.update({
            where: { streamId: event.streamId },
            data: { cancelledAt: event.timestamp },
          });
        }
        return;
      }

      await tx.stream.update({
        where: { streamId: event.streamId },
        data: {
          status: StreamStatus.CANCELLED,
          cancelledAt: event.timestamp,
        },
      });
      // The cancelling party (creator) receives the refund of the remaining balance.
      await this.recordWithdrawal(tx, {
        streamId: event.streamId,
        transactionType: StreamWithdrawalType.CANCELLED,
        amount,
        recipient: event.creator,
        txHash: event.txHash,
        timestamp: event.timestamp,
      });
    });
  }

  /**
   * Persist a single withdrawal transaction. Idempotent on replay and under
   * concurrency: the same (streamId, txHash, transactionType) is never stored
   * twice, and a racing insert that loses to another parser is treated as a
   * no-op rather than an error.
   *
   * Takes the transaction client so the write commits or rolls back together
   * with the caller's stream status update.
   */
  private async recordWithdrawal(
    db: Prisma.TransactionClient,
    withdrawal: {
      streamId: number;
      transactionType: StreamWithdrawalType;
      amount: bigint;
      recipient: string;
      txHash: string;
      timestamp: Date;
    }
  ): Promise<void> {
    try {
      await db.streamWithdrawal.upsert({
        where: {
          streamId_txHash_transactionType: {
            streamId: withdrawal.streamId,
            txHash: withdrawal.txHash,
            transactionType: withdrawal.transactionType,
          },
        },
        create: {
          streamId: withdrawal.streamId,
          transactionType: withdrawal.transactionType,
          amount: withdrawal.amount,
          recipient: withdrawal.recipient,
          txHash: withdrawal.txHash,
          timestamp: withdrawal.timestamp,
        },
        update: {}, // no-op on replay — withdrawal records are immutable
      });
    } catch (err) {
      // A concurrent parser recorded the same withdrawal first; do not apply twice.
      if (!isAlreadyAppliedConflict(err)) throw err;
    }
  }

  async parseMetadataUpdatedEvent(event: StreamMetadataUpdatedEvent): Promise<void> {
    // Update stream metadata while preserving financial terms
    // Financial terms (amount, creator, recipient) are immutable and not updated
    await this.prisma.stream.update({
      where: { streamId: event.streamId },
      data: {
        metadata: event.metadata || null,
      },
    });
  }

  async parseEvent(
    event: StreamCreatedEvent | StreamClaimedEvent | StreamCancelledEvent | StreamMetadataUpdatedEvent
  ): Promise<void> {
    switch (event.type) {
      case 'created':
        await this.parseCreatedEvent(event);
        break;
      case 'claimed':
        await this.parseClaimedEvent(event);
        break;
      case 'cancelled':
        await this.parseCancelledEvent(event);
        break;
      case 'metadata_updated':
        await this.parseMetadataUpdatedEvent(event);
        break;
      default: {
        // Fail loudly rather than dropping the event: an unrecognized type
        // means the projection would silently diverge from the chain. Only the
        // type label is reported, never the payload.
        const unknownType = (event as { type?: unknown } | null)?.type;
        throw new Error(`Unknown stream event type: ${String(unknownType)}`);
      }
    }
  }

  /**
   * Process events in timestamp order for chronological correctness.
   *
   * Events sharing an identical timestamp are ordered by a deterministic
   * tie-breaker (txHash, then event type, then streamId), so the projection
   * does not depend on the order in which the caller supplied them.
   *
   * Throws a `RangeError` without persisting anything when the batch holds more
   * than `MAX_CHRONOLOGICAL_BATCH_SIZE` events. Callers should split larger
   * inputs into multiple calls.
   */
  async processEventsInChronologicalOrder(
    events: Array<
      StreamCreatedEvent | StreamClaimedEvent | StreamCancelledEvent | StreamMetadataUpdatedEvent
    >
  ): Promise<void> {
    if (events.length > MAX_CHRONOLOGICAL_BATCH_SIZE) {
      throw new RangeError(
        `Chronological batch size ${events.length} exceeds maximum of ${MAX_CHRONOLOGICAL_BATCH_SIZE}`
      );
    }

    const sorted = [...events].sort(compareStreamEventsForReplay);

    // Reconcile lifecycle events that precede their stream's creation within
    // this batch (e.g. a `claimed` or `cancelled` timestamped before `created`).
    // The `created` event is the only source of the stream row, so every
    // non-created event for a streamId created in the same batch is applied
    // after that creation. Timestamp order is preserved within each deferred
    // group, and all events for a given stream are deferred together, so
    // per-stream ordering is unchanged.
    const createdStreamIds = new Set(
      events.filter((e) => e.type === 'created').map((e) => e.streamId)
    );
    const isDeferred = (
      e: StreamCreatedEvent | StreamClaimedEvent | StreamCancelledEvent | StreamMetadataUpdatedEvent
    ): boolean => e.type !== 'created' && createdStreamIds.has(e.streamId);
    const ordered = [
      ...sorted.filter((e) => !isDeferred(e)),
      ...sorted.filter((e) => isDeferred(e)),
    ];

    for (const event of ordered) {
      await this.parseEvent(event);
    }
  }
}
