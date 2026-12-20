import { PrismaClient, StreamStatus, StreamWithdrawalType } from '@prisma/client';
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
    try {
      await this.prisma.stream.upsert({
        where: { streamId: event.streamId },
        create: {
          streamId: event.streamId,
          creator: event.creator,
          recipient: event.recipient,
          amount: BigInt(event.amount),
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
  private async findStreamStatus(streamId: number): Promise<StreamStatus | null> {
    const stream = await this.prisma.stream.findUnique({
      where: { streamId },
      select: { status: true },
    });
    return stream?.status ?? null;
  }

  async parseClaimedEvent(event: StreamClaimedEvent): Promise<void> {
    // CANCELLED is terminal: a stale claim arriving after cancellation must not
    // move the stream back to CLAIMED or overwrite its terminal fields.
    const isTerminal = (await this.findStreamStatus(event.streamId)) === StreamStatus.CANCELLED;
    if (!isTerminal) {
      await this.prisma.stream.update({
        where: { streamId: event.streamId },
        data: {
          status: StreamStatus.CLAIMED,
          claimedAt: event.timestamp,
        },
      });
    }
    await this.recordWithdrawal({
      streamId: event.streamId,
      transactionType: StreamWithdrawalType.CLAIMED,
      amount: event.amount,
      recipient: event.recipient,
      txHash: event.txHash,
      timestamp: event.timestamp,
    });
  }

  async parseCancelledEvent(event: StreamCancelledEvent): Promise<void> {
    // CANCELLED is terminal: a stale or repeated cancel must keep the original
    // terminal timestamp rather than overwriting it.
    const isTerminal = (await this.findStreamStatus(event.streamId)) === StreamStatus.CANCELLED;
    if (!isTerminal) {
      await this.prisma.stream.update({
        where: { streamId: event.streamId },
        data: {
          status: StreamStatus.CANCELLED,
          cancelledAt: event.timestamp,
        },
      });
    }
    // The cancelling party (creator) receives the refund of the remaining balance.
    await this.recordWithdrawal({
      streamId: event.streamId,
      transactionType: StreamWithdrawalType.CANCELLED,
      amount: event.refundAmount,
      recipient: event.creator,
      txHash: event.txHash,
      timestamp: event.timestamp,
    });
  }

  /**
   * Persist a single withdrawal transaction. Idempotent on replay and under
   * concurrency: the same (streamId, txHash, transactionType) is never stored
   * twice, and a racing insert that loses to another parser is treated as a
   * no-op rather than an error.
   */
  private async recordWithdrawal(withdrawal: {
    streamId: number;
    transactionType: StreamWithdrawalType;
    amount: string;
    recipient: string;
    txHash: string;
    timestamp: Date;
  }): Promise<void> {
    try {
      await this.prisma.streamWithdrawal.upsert({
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
          amount: BigInt(withdrawal.amount),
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
    }
  }

  /**
   * Process events in timestamp order for chronological correctness.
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

    const sorted = [...events].sort(
      (a, b) => a.timestamp.getTime() - b.timestamp.getTime()
    );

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
