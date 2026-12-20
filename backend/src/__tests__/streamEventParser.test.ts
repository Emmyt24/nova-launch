import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PrismaClient, StreamStatus, StreamWithdrawalType } from '@prisma/client';
import {
  StreamEventParser,
  parseStreamAmount,
  MAX_CHRONOLOGICAL_BATCH_SIZE,
} from '../services/streamEventParser';
import { streamEventFixtures } from './fixtures/streamEvents';

describe('parseStreamAmount — amount validation before BigInt conversion', () => {
  it('accepts zero and large unsigned integer strings', () => {
    expect(parseStreamAmount('0', 'amount')).toBe(0n);
    expect(parseStreamAmount('1000', 'amount')).toBe(1000n);
    const u128Max = '340282366920938463463374607431768211455';
    expect(parseStreamAmount(u128Max, 'amount')).toBe(BigInt(u128Max));
  });

  it.each([
    ['empty string', ''],
    ['negative', '-1'],
    ['leading plus', '+1'],
    ['whitespace', ' 1 '],
    ['fractional', '1.5'],
    ['exponent', '1e3'],
    ['hex', '0x10'],
    ['trailing junk', '12abc'],
    ['number type', 12345],
    ['null', null],
    ['undefined', undefined],
  ])('rejects %s without echoing the value', (_label, value) => {
    expect(() => parseStreamAmount(value, 'amount')).toThrow(
      'Invalid stream event amount: amount must be an unsigned integer string'
    );
  });

  it('does not write to the database when a claimed amount is malformed', async () => {
    const streamUpdate = vi.fn();
    const withdrawalUpsert = vi.fn();
    const prisma = {
      stream: { update: streamUpdate },
      streamWithdrawal: { upsert: withdrawalUpsert },
    } as unknown as PrismaClient;
    const parser = new StreamEventParser(prisma);

    await expect(
      parser.parseEvent({
        type: 'claimed',
        streamId: 300,
        recipient: 'GRECIPIENT',
        amount: 'not-a-number',
        txHash: '0xbad',
        timestamp: new Date(),
      })
    ).rejects.toThrow('Invalid stream event amount');

    expect(streamUpdate).not.toHaveBeenCalled();
    expect(withdrawalUpsert).not.toHaveBeenCalled();
  });

  it('does not write to the database when a cancelled refundAmount is malformed', async () => {
    const streamUpdate = vi.fn();
    const withdrawalUpsert = vi.fn();
    const prisma = {
      stream: { update: streamUpdate },
      streamWithdrawal: { upsert: withdrawalUpsert },
    } as unknown as PrismaClient;
    const parser = new StreamEventParser(prisma);

    await expect(
      parser.parseEvent({
        type: 'cancelled',
        streamId: 301,
        creator: 'GCREATOR',
        refundAmount: '-5',
        txHash: '0xbad2',
        timestamp: new Date(),
      })
    ).rejects.toThrow('refundAmount');

    expect(streamUpdate).not.toHaveBeenCalled();
    expect(withdrawalUpsert).not.toHaveBeenCalled();
  });
});

import claimFixtures from './fixtures/streamClaimDifferential.json';

// ---------------------------------------------------------------------------
// Malformed-payload guard tests — pure unit tests, no real DB required.
//
// These verify that StreamEventParser.parseEvent rejects or throws on inputs
// that are structurally invalid (missing required fields, wrong types, etc.)
// without relying on a live Prisma connection.
// ---------------------------------------------------------------------------

describe('StreamEventParser — malformed-payload guard', () => {
  type MalformedFixture = {
    label: string;
    event: any;
    expectRejection: boolean;
  };

  // Build a minimal mock for Prisma that records calls but never actually writes.
  const upsertMock = vi.fn().mockResolvedValue({});
  const updateMock = vi.fn().mockResolvedValue({});
  const findUniqueMock = vi.fn().mockResolvedValue(null);
  const withdrawalUpsertMock = vi.fn(async () => ({}));

  const mockPrisma = {
    streamWithdrawal: {
      upsert: withdrawalUpsertMock,
    },
    stream: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: upsertMock,
      update: updateMock,
      findUnique: findUniqueMock,
    },
    $transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb(mockPrisma)),
  } as unknown as PrismaClient;

  const parser = new StreamEventParser(mockPrisma);

  beforeEach(() => {
    upsertMock.mockClear();
    updateMock.mockClear();
    findUniqueMock.mockReset();
    findUniqueMock.mockResolvedValue(null);
    withdrawalUpsertMock.mockClear();
  });

  describe('repeated cancellation events', () => {
    const firstAt = new Date('2026-03-01T00:00:00Z');
    const laterAt = new Date('2026-03-02T00:00:00Z');
    const cancelEvent = (txHash: string, timestamp: Date) => ({
      type: 'cancelled' as const,
      streamId: 304,
      creator: 'GCREATOR_REPEAT',
      refundAmount: '1000',
      txHash,
      timestamp,
    });

    it('records the refund and sets cancelledAt on the first cancellation', async () => {
      await parser.parseCancelledEvent(cancelEvent('0xfirst', firstAt));

      expect(updateMock).toHaveBeenCalledOnce();
      expect(updateMock.mock.calls[0][0].data.status).toBe(StreamStatus.CANCELLED);
      expect(withdrawalUpsertMock).toHaveBeenCalledOnce();
    });

    it('does not overwrite cancelledAt or record a second refund on a later cancellation', async () => {
      findUniqueMock.mockResolvedValueOnce({ status: StreamStatus.CANCELLED, cancelledAt: firstAt });

      await parser.parseCancelledEvent(cancelEvent('0xsecond', laterAt));

      expect(updateMock).not.toHaveBeenCalled();
      expect(withdrawalUpsertMock).not.toHaveBeenCalled();
    });

    it('keeps the earliest cancelledAt when an earlier cancellation arrives after a later one', async () => {
      findUniqueMock.mockResolvedValueOnce({ status: StreamStatus.CANCELLED, cancelledAt: laterAt });

      await parser.parseCancelledEvent(cancelEvent('0xearlier', firstAt));

      expect(updateMock).toHaveBeenCalledOnce();
      expect(updateMock.mock.calls[0][0].data).toEqual({ cancelledAt: firstAt });
      expect(withdrawalUpsertMock).not.toHaveBeenCalled();
    });

    it('propagates database failures from the lookup instead of swallowing them', async () => {
      findUniqueMock.mockRejectedValueOnce(new Error('db unavailable'));

      await expect(parser.parseCancelledEvent(cancelEvent('0xerr', firstAt))).rejects.toThrow(
        'db unavailable'
      );
      expect(updateMock).not.toHaveBeenCalled();
      expect(withdrawalUpsertMock).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Table of malformed payloads
  // ---------------------------------------------------------------------------
  const malformedFixtures: MalformedFixture[] = [
    {
      label: 'missing type field',
      event: {
        // no `type`
        streamId: 99,
        creator: 'GCREATOR',
        recipient: 'GRECIPIENT',
        amount: '1000',
        txHash: '0xabc',
        timestamp: new Date(),
      },
      expectRejection: true,
    },
    {
      label: 'unknown event type string',
      event: {
        type: 'unknown_event_xyz',
        streamId: 99,
        txHash: '0xabc',
        timestamp: new Date(),
      },
      expectRejection: true, // parseEvent reports unknown types instead of no-op'ing
    },
    {
      label: 'created event with null streamId',
      event: {
        type: 'created',
        streamId: null,
        creator: 'GCREATOR',
        recipient: 'GRECIPIENT',
        amount: '1000',
        txHash: '0xabc',
        timestamp: new Date(),
      },
      expectRejection: true,
    },
    {
      label: 'created event with negative amount string',
      event: {
        type: 'created',
        streamId: 200,
        creator: 'GCREATOR',
        recipient: 'GRECIPIENT',
        amount: '-999',
        hasMetadata: false,
        metadata: null,
        txHash: '0xneg',
        timestamp: new Date(),
      },
      // On-chain amounts are unsigned; reject before BigInt conversion.
      expectRejection: true,
    },
    {
      label: 'created event with non-numeric amount string',
      event: {
        type: 'created',
        streamId: 204,
        creator: 'GCREATOR',
        recipient: 'GRECIPIENT',
        amount: '12abc',
        hasMetadata: false,
        metadata: null,
        txHash: '0xnan',
        timestamp: new Date(),
      },
      expectRejection: true,
    },
    {
      label: 'created event with fractional amount string',
      event: {
        type: 'created',
        streamId: 205,
        creator: 'GCREATOR',
        recipient: 'GRECIPIENT',
        amount: '1.5',
        hasMetadata: false,
        metadata: null,
        txHash: '0xfrac',
        timestamp: new Date(),
      },
      expectRejection: true,
    },
    {
      label: 'created event with empty amount string',
      event: {
        type: 'created',
        streamId: 206,
        creator: 'GCREATOR',
        recipient: 'GRECIPIENT',
        amount: '',
        hasMetadata: false,
        metadata: null,
        txHash: '0xempty',
        timestamp: new Date(),
      },
      expectRejection: true,
    },
    {
      label: 'created event with missing timestamp',
      event: {
        type: 'created',
        streamId: 201,
        creator: 'GCREATOR',
        recipient: 'GRECIPIENT',
        amount: '500',
        hasMetadata: false,
        metadata: null,
        txHash: '0xnotimestamp',
        // timestamp intentionally omitted
      },
      expectRejection: true,
    },
    {
      label: 'claimed event with missing streamId',
      event: {
        type: 'claimed',
        recipient: 'GRECIPIENT',
        amount: '500',
        txHash: '0xabc',
        timestamp: new Date(),
        // streamId intentionally omitted
      },
      expectRejection: true,
    },
    {
      label: 'claimed event with non-string amount',
      event: {
        type: 'claimed',
        streamId: 202,
        recipient: 'GRECIPIENT',
        amount: 12345, // number, not string
        txHash: '0xabc',
        timestamp: new Date(),
      },
      // StreamClaimedEvent.amount is typed as string; reject before writing.
      expectRejection: true,
    },
    {
      label: 'cancelled event with missing creator',
      event: {
        type: 'cancelled',
        streamId: 203,
        // creator omitted
        refundAmount: '0',
        txHash: '0xabc',
        timestamp: new Date(),
      },
      expectRejection: false, // parser doesn't validate creator presence
    },
    {
      label: 'metadata_updated event with completely empty object',
      event: {},
      expectRejection: true,
    },
    {
      label: 'event is null',
      event: null,
      expectRejection: true,
    },
    {
      label: 'event is a plain string',
      event: 'not_an_object',
      expectRejection: true,
    },
    {
      label: 'event is a number',
      event: 42,
      expectRejection: true,
    },
  ];

  it('reports unknown event types with an error and performs no writes', async () => {
    upsertMock.mockClear();
    updateMock.mockClear();
    withdrawalUpsertMock.mockClear();

    const unknown = {
      type: 'stream_mystery',
      streamId: 300,
      txHash: '0xmystery',
      timestamp: new Date(),
    } as any;

    await expect(parser.parseEvent(unknown)).rejects.toThrow(
      'Unknown stream event type: stream_mystery'
    );
    expect(upsertMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(withdrawalUpsertMock).not.toHaveBeenCalled();
  });

  for (const fixture of malformedFixtures) {
    if (fixture.expectRejection) {
      it(`rejects: ${fixture.label}`, async () => {
        await expect(parser.parseEvent(fixture.event)).rejects.toThrow();
      });
    } else {
      it(`does not throw: ${fixture.label}`, async () => {
        await expect(parser.parseEvent(fixture.event)).resolves.not.toThrow();
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Valid baseline — verifies the mock Prisma receives well-formed arguments
  // when a correctly structured created event is supplied.
  // ---------------------------------------------------------------------------
  it('valid created event calls prisma.stream.upsert with correct fields', async () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const event = {
      type: 'created' as const,
      streamId: 300,
      creator: 'GCREATOR_VALID',
      recipient: 'GRECIPIENT_VALID',
      amount: '5000000000',
      hasMetadata: true,
      metadata: 'ipfs://QmValid',
      txHash: '0xvalidhash',
      timestamp: now,
    };

    await parser.parseCreatedEvent(event);

    expect(upsertMock).toHaveBeenCalledOnce();
    const call = upsertMock.mock.calls[0][0];
    expect(call.where.streamId).toBe(300);
    expect(call.create.creator).toBe('GCREATOR_VALID');
    expect(call.create.recipient).toBe('GRECIPIENT_VALID');
    expect(call.create.amount).toBe(BigInt('5000000000'));
    expect(call.create.metadata).toBe('ipfs://QmValid');
    expect(call.create.createdAt).toEqual(now);
    // Replay idempotency: update block must be a no-op
    expect(Object.keys(call.update)).toHaveLength(0);
  });

  it('valid claimed event calls prisma.stream.update with status CLAIMED', async () => {
    const claimedAt = new Date('2026-02-01T00:00:00Z');
    const event = {
      type: 'claimed' as const,
      streamId: 301,
      recipient: 'GRECIPIENT_VALID',
      amount: '5000000000',
      txHash: '0xclaimedvalid',
      timestamp: claimedAt,
    };

    await parser.parseClaimedEvent(event);

    expect(updateMock).toHaveBeenCalledOnce();
    const call = updateMock.mock.calls[0][0];
    expect(call.where.streamId).toBe(301);
    expect(call.data.status).toBe(StreamStatus.CLAIMED);
    expect(call.data.claimedAt).toEqual(claimedAt);
  });

  it('valid cancelled event calls prisma.stream.update with status CANCELLED', async () => {
    const cancelledAt = new Date('2026-03-01T00:00:00Z');
    const event = {
      type: 'cancelled' as const,
      streamId: 302,
      creator: 'GCREATOR_VALID',
      refundAmount: '5000000000',
      txHash: '0xcancelledvalid',
      timestamp: cancelledAt,
    };

    await parser.parseCancelledEvent(event);

    expect(updateMock).toHaveBeenCalledOnce();
    const call = updateMock.mock.calls[0][0];
    expect(call.where.streamId).toBe(302);
    expect(call.data.status).toBe(StreamStatus.CANCELLED);
    expect(call.data.cancelledAt).toEqual(cancelledAt);
  });

  it('valid metadata_updated event calls prisma.stream.update with new metadata', async () => {
    const event = {
      type: 'metadata_updated' as const,
      streamId: 303,
      updater: 'GCREATOR_VALID',
      hasMetadata: true,
      metadata: 'ipfs://QmNewMetadata',
      txHash: '0xmetavalid',
      timestamp: new Date(),
    };

    await parser.parseMetadataUpdatedEvent(event);

    expect(updateMock).toHaveBeenCalledOnce();
    const call = updateMock.mock.calls[0][0];
    expect(call.where.streamId).toBe(303);
    expect(call.data.metadata).toBe('ipfs://QmNewMetadata');
  });

  it('replayed claimed event upserts the withdrawal on the same composite key with a no-op update', async () => {
    const event = {
      type: 'claimed' as const,
      streamId: 305,
      recipient: 'GRECIPIENT_VALID',
      amount: '400',
      txHash: '0xreplayclaim',
      timestamp: new Date('2026-04-01T00:00:00Z'),
    };

    // Deliver the same event twice, as a replay would.
    await parser.parseEvent(event);
    await parser.parseEvent(event);

    expect(withdrawalUpsertMock).toHaveBeenCalledTimes(2);
    const [first, second] = withdrawalUpsertMock.mock.calls.map((c) => c[0] as any);
    expect(second.where).toEqual(first.where);
    expect(first.where.streamId_txHash_transactionType).toEqual({
      streamId: 305,
      txHash: '0xreplayclaim',
      transactionType: StreamWithdrawalType.CLAIMED,
    });
    // Replay must never mutate an existing withdrawal record.
    expect(Object.keys(second.update)).toHaveLength(0);
    expect(second.create.amount).toBe(BigInt('400'));
  });

  it('replayed cancelled event keys the refund withdrawal by CANCELLED type, not CLAIMED', async () => {
    const event = {
      type: 'cancelled' as const,
      streamId: 306,
      creator: 'GCREATOR_VALID',
      refundAmount: '250',
      txHash: '0xreplaycancel',
      timestamp: new Date('2026-04-02T00:00:00Z'),
    };

    await parser.parseEvent(event);
    await parser.parseEvent(event);

    expect(withdrawalUpsertMock).toHaveBeenCalledTimes(2);
    const call = withdrawalUpsertMock.mock.calls[1][0] as any;
    expect(call.where.streamId_txHash_transactionType.transactionType).toBe(
      StreamWithdrawalType.CANCELLED
    );
    expect(call.create.recipient).toBe('GCREATOR_VALID');
    expect(Object.keys(call.update)).toHaveLength(0);
  });

  it('metadata_updated with hasMetadata=false clears metadata to null', async () => {
    const event = {
      type: 'metadata_updated' as const,
      streamId: 304,
      updater: 'GCREATOR_VALID',
      hasMetadata: false,
      // metadata field intentionally absent
      txHash: '0xmetaclear',
      timestamp: new Date(),
    };

    await parser.parseMetadataUpdatedEvent(event);

    expect(updateMock).toHaveBeenCalledOnce();
    const call = updateMock.mock.calls[0][0];
    expect(call.data.metadata).toBeNull();
  });
});

const prisma = new PrismaClient();
const parser = new StreamEventParser(prisma);

// ---------------------------------------------------------------------------
// Terminal-state guard — pure unit tests, no real DB required.
//
// CANCELLED is terminal. Lifecycle events that arrive after cancellation must
// not move the projection row (status / claimedAt / cancelledAt). Withdrawal
// records remain idempotent per (streamId, txHash, transactionType).
// ---------------------------------------------------------------------------

describe('StreamEventParser — stale events after terminal state', () => {
  const findUniqueMock = vi.fn();
  const upsertMock = vi.fn().mockResolvedValue({});
  const updateMock = vi.fn().mockResolvedValue({});
  const withdrawalUpsertMock = vi.fn(async (_args: any) => ({}));

  const mockPrisma = {
    stream: {
      findUnique: findUniqueMock,
      upsert: upsertMock,
      update: updateMock,
    },
    streamWithdrawal: {
      upsert: withdrawalUpsertMock,
    },
  } as unknown as PrismaClient;

  const parser = new StreamEventParser(mockPrisma);

  beforeEach(() => {
    findUniqueMock.mockReset();
    upsertMock.mockClear();
    updateMock.mockClear();
    withdrawalUpsertMock.mockClear();
  });

  it('stale claimed event after CANCELLED does not update the stream row', async () => {
    findUniqueMock.mockResolvedValue({ status: StreamStatus.CANCELLED });

    await parser.parseClaimedEvent({
      type: 'claimed',
      streamId: 401,
      recipient: 'GRECIPIENT',
      amount: '100',
      txHash: '0xstaleclaim',
      timestamp: new Date('2026-05-01T00:00:00Z'),
    });

    expect(findUniqueMock).toHaveBeenCalledWith({
      where: { streamId: 401 },
      select: { status: true },
    });
    expect(updateMock).not.toHaveBeenCalled();
    // Withdrawal ledger stays idempotent and is still keyed by txHash.
    expect(withdrawalUpsertMock).toHaveBeenCalledOnce();
    expect((withdrawalUpsertMock.mock.calls[0][0] as any).where.streamId_txHash_transactionType).toEqual({
      streamId: 401,
      txHash: '0xstaleclaim',
      transactionType: StreamWithdrawalType.CLAIMED,
    });
  });

  it('repeated cancelled event after CANCELLED keeps the original cancelledAt', async () => {
    findUniqueMock.mockResolvedValue({ status: StreamStatus.CANCELLED });

    await parser.parseCancelledEvent({
      type: 'cancelled',
      streamId: 402,
      creator: 'GCREATOR',
      refundAmount: '0',
      txHash: '0xrepeatcancel',
      timestamp: new Date('2026-05-02T00:00:00Z'),
    });

    expect(updateMock).not.toHaveBeenCalled();
    expect(withdrawalUpsertMock).toHaveBeenCalledOnce();
  });

  it('claimed event on a CLAIMED stream still updates (partial claims are not terminal)', async () => {
    findUniqueMock.mockResolvedValue({ status: StreamStatus.CLAIMED });
    const claimedAt = new Date('2026-05-03T00:00:00Z');

    await parser.parseClaimedEvent({
      type: 'claimed',
      streamId: 403,
      recipient: 'GRECIPIENT',
      amount: '50',
      txHash: '0xsecondclaim',
      timestamp: claimedAt,
    });

    expect(updateMock).toHaveBeenCalledOnce();
    expect((updateMock.mock.calls[0][0] as any).data).toEqual({
      status: StreamStatus.CLAIMED,
      claimedAt,
    });
  });

  it('cancelled event on a CREATED stream still transitions to CANCELLED', async () => {
    findUniqueMock.mockResolvedValue({ status: StreamStatus.CREATED });
    const cancelledAt = new Date('2026-05-04T00:00:00Z');

    await parser.parseCancelledEvent({
      type: 'cancelled',
      streamId: 404,
      creator: 'GCREATOR',
      refundAmount: '900',
      txHash: '0xfirstcancel',
      timestamp: cancelledAt,
    });

    expect(updateMock).toHaveBeenCalledOnce();
    expect((updateMock.mock.calls[0][0] as any).data).toEqual({
      status: StreamStatus.CANCELLED,
      cancelledAt,
    });
  });

  it('missing stream row still surfaces the update failure to the caller', async () => {
    findUniqueMock.mockResolvedValue(null);
    updateMock.mockRejectedValueOnce(new Error('Record to update not found.'));

    await expect(
      parser.parseClaimedEvent({
        type: 'claimed',
        streamId: 405,
        recipient: 'GRECIPIENT',
        amount: '10',
        txHash: '0xmissing',
        timestamp: new Date('2026-05-05T00:00:00Z'),
      })
    ).rejects.toThrow('Record to update not found.');
  });
});

describe('StreamEventParser', () => {
  beforeEach(async () => {
    await prisma.stream.deleteMany();
  });

  afterEach(async () => {
    await prisma.stream.deleteMany();
  });

  describe('parseCreatedEvent', () => {
    it('should parse and store stream created event with metadata', async () => {
      await parser.parseCreatedEvent(streamEventFixtures.created);

      const stream = await prisma.stream.findUnique({
        where: { streamId: streamEventFixtures.created.streamId },
      });

      expect(stream).toBeDefined();
      expect(stream?.streamId).toBe(streamEventFixtures.created.streamId);
      expect(stream?.creator).toBe(streamEventFixtures.created.creator);
      expect(stream?.recipient).toBe(streamEventFixtures.created.recipient);
      expect(stream?.amount).toBe(BigInt(streamEventFixtures.created.amount));
      expect(stream?.metadata).toBe(streamEventFixtures.created.metadata);
      expect(stream?.status).toBe(StreamStatus.CREATED);
      expect(stream?.txHash).toBe(streamEventFixtures.created.txHash);
    });

    it('should parse and store stream created event without metadata', async () => {
      await parser.parseCreatedEvent(streamEventFixtures.createdWithoutMetadata);

      const stream = await prisma.stream.findUnique({
        where: { streamId: streamEventFixtures.createdWithoutMetadata.streamId },
      });

      expect(stream).toBeDefined();
      expect(stream?.metadata).toBeNull();
      expect(stream?.status).toBe(StreamStatus.CREATED);
    });
  });

  describe('parseClaimedEvent', () => {
    it('should update stream status to CLAIMED', async () => {
      // First create a stream
      await parser.parseCreatedEvent(streamEventFixtures.created);

      // Then claim it
      await parser.parseClaimedEvent(streamEventFixtures.claimed);

      const stream = await prisma.stream.findUnique({
        where: { streamId: streamEventFixtures.claimed.streamId },
      });

      expect(stream?.status).toBe(StreamStatus.CLAIMED);
      expect(stream?.claimedAt).toBeDefined();
    });
  });

  describe('parseCancelledEvent', () => {
    it('should update stream status to CANCELLED', async () => {
      // First create a stream
      await parser.parseCreatedEvent(streamEventFixtures.createdWithoutMetadata);

      // Then cancel it
      await parser.parseCancelledEvent(streamEventFixtures.cancelled);

      const stream = await prisma.stream.findUnique({
        where: { streamId: streamEventFixtures.cancelled.streamId },
      });

      expect(stream?.status).toBe(StreamStatus.CANCELLED);
      expect(stream?.cancelledAt).toBeDefined();
    });
  });

  describe('parseMetadataUpdatedEvent', () => {
    it('should update stream metadata while preserving financial terms', async () => {
      // First create a stream with initial metadata
      await parser.parseCreatedEvent(streamEventFixtures.created);

      const originalStream = await prisma.stream.findUnique({
        where: { streamId: streamEventFixtures.created.streamId },
      });

      expect(originalStream?.metadata).toBe(streamEventFixtures.created.metadata);

      // Update metadata
      const metadataUpdateEvent = {
        type: 'metadata_updated' as const,
        streamId: streamEventFixtures.created.streamId,
        updater: streamEventFixtures.created.creator,
        hasMetadata: true,
        metadata: 'ipfs://QmUpdatedMetadata',
        txHash: '0xnewtxhash',
        timestamp: new Date(),
      };

      await parser.parseMetadataUpdatedEvent(metadataUpdateEvent);

      const updatedStream = await prisma.stream.findUnique({
        where: { streamId: streamEventFixtures.created.streamId },
      });

      // Verify metadata was updated
      expect(updatedStream?.metadata).toBe('ipfs://QmUpdatedMetadata');

      // Verify financial terms remain unchanged
      expect(updatedStream?.creator).toBe(originalStream?.creator);
      expect(updatedStream?.recipient).toBe(originalStream?.recipient);
      expect(updatedStream?.amount).toBe(originalStream?.amount);
      expect(updatedStream?.status).toBe(originalStream?.status);
    });

    it('should clear metadata when updated to None', async () => {
      // First create a stream with metadata
      await parser.parseCreatedEvent(streamEventFixtures.created);

      // Update metadata to None (clear it)
      const metadataUpdateEvent = {
        type: 'metadata_updated' as const,
        streamId: streamEventFixtures.created.streamId,
        updater: streamEventFixtures.created.creator,
        hasMetadata: false,
        txHash: '0xnewtxhash',
        timestamp: new Date(),
      };

      await parser.parseMetadataUpdatedEvent(metadataUpdateEvent);

      const updatedStream = await prisma.stream.findUnique({
        where: { streamId: streamEventFixtures.created.streamId },
      });

      // Verify metadata was cleared
      expect(updatedStream?.metadata).toBeNull();

      // Verify financial terms remain unchanged
      expect(updatedStream?.creator).toBe(streamEventFixtures.created.creator);
      expect(updatedStream?.recipient).toBe(streamEventFixtures.created.recipient);
      expect(updatedStream?.amount).toBe(BigInt(streamEventFixtures.created.amount));
    });

    it('should not allow mutation of financial terms through metadata update', async () => {
      // First create a stream
      await parser.parseCreatedEvent(streamEventFixtures.created);

      const originalStream = await prisma.stream.findUnique({
        where: { streamId: streamEventFixtures.created.streamId },
      });

      // Attempt to update metadata (should only update metadata, not financial terms)
      const metadataUpdateEvent = {
        type: 'metadata_updated' as const,
        streamId: streamEventFixtures.created.streamId,
        updater: streamEventFixtures.created.creator,
        hasMetadata: true,
        metadata: 'New metadata',
        txHash: '0xnewtxhash',
        timestamp: new Date(),
      };

      await parser.parseMetadataUpdatedEvent(metadataUpdateEvent);

      const updatedStream = await prisma.stream.findUnique({
        where: { streamId: streamEventFixtures.created.streamId },
      });

      // Verify only metadata changed
      expect(updatedStream?.metadata).toBe('New metadata');
      expect(updatedStream?.creator).toBe(originalStream?.creator);
      expect(updatedStream?.recipient).toBe(originalStream?.recipient);
      expect(updatedStream?.amount).toBe(originalStream?.amount);
      expect(updatedStream?.status).toBe(originalStream?.status);
    });
  });

  describe('parseEvent', () => {
    it('should route to correct parser based on event type', async () => {
      // Test created event routing
      await parser.parseEvent(streamEventFixtures.created);
      let stream = await prisma.stream.findUnique({
        where: { streamId: streamEventFixtures.created.streamId },
      });
      expect(stream?.status).toBe(StreamStatus.CREATED);

      // Test metadata update event routing
      const metadataUpdateEvent = {
        type: 'metadata_updated' as const,
        streamId: streamEventFixtures.created.streamId,
        updater: streamEventFixtures.created.creator,
        hasMetadata: true,
        metadata: 'Updated via parseEvent',
        txHash: '0xnewtxhash',
        timestamp: new Date(),
      };

      await parser.parseEvent(metadataUpdateEvent);
      stream = await prisma.stream.findUnique({
        where: { streamId: streamEventFixtures.created.streamId },
      });
      expect(stream?.metadata).toBe('Updated via parseEvent');
    });
  });

  describe('parseEvent - full lifecycle', () => {
    it('should handle complete stream lifecycle: created -> claimed', async () => {
      await parser.parseEvent(streamEventFixtures.created);
      await parser.parseEvent(streamEventFixtures.claimed);

      const stream = await prisma.stream.findUnique({
        where: { streamId: streamEventFixtures.created.streamId },
      });

      expect(stream?.status).toBe(StreamStatus.CLAIMED);
      expect(stream?.createdAt).toEqual(streamEventFixtures.created.timestamp);
      expect(stream?.claimedAt).toEqual(streamEventFixtures.claimed.timestamp);
      expect(stream?.cancelledAt).toBeNull();
    });

    it('should handle complete stream lifecycle: created -> cancelled', async () => {
      await parser.parseEvent(streamEventFixtures.createdWithoutMetadata);
      await parser.parseEvent(streamEventFixtures.cancelled);

      const stream = await prisma.stream.findUnique({
        where: { streamId: streamEventFixtures.createdWithoutMetadata.streamId },
      });

      expect(stream?.status).toBe(StreamStatus.CANCELLED);
      expect(stream?.createdAt).toEqual(streamEventFixtures.createdWithoutMetadata.timestamp);
      expect(stream?.cancelledAt).toEqual(streamEventFixtures.cancelled.timestamp);
      expect(stream?.claimedAt).toBeNull();
    });
  });

  describe('event-to-database mapping validation', () => {
    it('should correctly map all created event fields to database', async () => {
      const event = streamEventFixtures.created;
      await parser.parseCreatedEvent(event);

      const stream = await prisma.stream.findUnique({
        where: { streamId: event.streamId },
      });

      expect(stream).toMatchObject({
        streamId: event.streamId,
        creator: event.creator,
        recipient: event.recipient,
        amount: BigInt(event.amount),
        metadata: event.metadata,
        status: StreamStatus.CREATED,
        txHash: event.txHash,
        createdAt: event.timestamp,
        claimedAt: null,
        cancelledAt: null,
      });
    });

    it('should correctly map claimed event state transition', async () => {
      await parser.parseCreatedEvent(streamEventFixtures.created);
      await parser.parseClaimedEvent(streamEventFixtures.claimed);

      const stream = await prisma.stream.findUnique({
        where: { streamId: streamEventFixtures.claimed.streamId },
      });

      expect(stream?.status).toBe(StreamStatus.CLAIMED);
      expect(stream?.claimedAt).toEqual(streamEventFixtures.claimed.timestamp);
      expect(stream?.cancelledAt).toBeNull();
    });

    it('should correctly map cancelled event state transition', async () => {
      await parser.parseCreatedEvent(streamEventFixtures.createdWithoutMetadata);
      await parser.parseCancelledEvent(streamEventFixtures.cancelled);

      const stream = await prisma.stream.findUnique({
        where: { streamId: streamEventFixtures.cancelled.streamId },
      });

      expect(stream?.status).toBe(StreamStatus.CANCELLED);
      expect(stream?.cancelledAt).toEqual(streamEventFixtures.cancelled.timestamp);
      expect(stream?.claimedAt).toBeNull();
    });
  });

  describe('chronological stream event processing integration', () => {
    it('should apply out-of-order events by timestamp and final state by temporal ordering', async () => {
      const streamId = 500;
      const created = {
        type: 'created' as const,
        streamId,
        creator: 'GCREATOR',
        recipient: 'GRECIPIENT',
        amount: '1000',
        hasMetadata: false,
        metadata: null,
        txHash: '0xcreated',
        timestamp: new Date(1000),
      };

      const claimed = {
        type: 'claimed' as const,
        streamId,
        recipient: 'GRECIPIENT',
        amount: '1000',
        txHash: '0xclaimed',
        timestamp: new Date(3000),
      };

      const cancelledLate = {
        type: 'cancelled' as const,
        streamId,
        creator: 'GCREATOR',
        refundAmount: '0',
        txHash: '0xcancelled',
        timestamp: new Date(2000),
      };

      // Inject in non-chronological order (claimed before cancelled)
      await parser.processEventsInChronologicalOrder([created, claimed, cancelledLate]);

      const stream = await prisma.stream.findUnique({ where: { streamId } });
      expect(stream).toBeDefined();
      expect(stream?.createdAt).toEqual(created.timestamp);
      expect(stream?.cancelledAt).toEqual(cancelledLate.timestamp);
      expect(stream?.claimedAt).toEqual(claimed.timestamp);
      expect(stream?.status).toBe(StreamStatus.CLAIMED);
    });

    it('should accept a late-arriving historical event and keep final state chronological', async () => {
      const streamId = 501;
      const created = {
        type: 'created' as const,
        streamId,
        creator: 'GCREATOR',
        recipient: 'GRECIPIENT',
        amount: '1000',
        hasMetadata: true,
        metadata: 'ipfs://initial',
        txHash: '0xcreated2',
        timestamp: new Date(1000),
      };

      const claimed = {
        type: 'claimed' as const,
        streamId,
        recipient: 'GRECIPIENT',
        amount: '1000',
        txHash: '0xclaimed2',
        timestamp: new Date(4000),
      };

      const metadataLate = {
        type: 'metadata_updated' as const,
        streamId,
        updater: 'GCREATOR',
        hasMetadata: true,
        metadata: 'ipfs://late',
        txHash: '0xlate',
        timestamp: new Date(2000),
      };

      await parser.processEventsInChronologicalOrder([created, claimed]);
      await parser.processEventsInChronologicalOrder([metadataLate]);

      const stream = await prisma.stream.findUnique({ where: { streamId } });
      expect(stream?.metadata).toBe('ipfs://late');
      expect(stream?.status).toBe(StreamStatus.CLAIMED);
      expect(stream?.claimedAt).toEqual(claimed.timestamp);
    });

    it('should reconcile a metadata update that precedes its creation within the same batch', async () => {
      const streamId = 502;
      const metadataEarly = {
        type: 'metadata_updated' as const,
        streamId,
        updater: 'GCREATOR',
        hasMetadata: true,
        metadata: 'ipfs://early-update',
        txHash: '0xearlymeta',
        timestamp: new Date(500),
      };

      const created = {
        type: 'created' as const,
        streamId,
        creator: 'GCREATOR',
        recipient: 'GRECIPIENT',
        amount: '1000',
        hasMetadata: true,
        metadata: 'ipfs://initial',
        txHash: '0xcreated3',
        timestamp: new Date(1000),
      };

      // The metadata update's timestamp sorts before the creation; it must not
      // fail with a missing-stream error and must be applied on top of creation.
      await expect(
        parser.processEventsInChronologicalOrder([metadataEarly, created])
      ).resolves.toBeUndefined();

      const stream = await prisma.stream.findUnique({ where: { streamId } });
      expect(stream?.creator).toBe('GCREATOR');
      expect(stream?.amount).toBe(BigInt('1000'));
      expect(stream?.metadata).toBe('ipfs://early-update');
    });

    it('should reconcile a claim that precedes its creation within the same batch', async () => {
      const streamId = 504;
      const claimedEarly = {
        type: 'claimed' as const,
        streamId,
        recipient: 'GRECIPIENT',
        amount: '400',
        txHash: '0xearlyclaim',
        timestamp: new Date(500),
      };

      const created = {
        type: 'created' as const,
        streamId,
        creator: 'GCREATOR',
        recipient: 'GRECIPIENT',
        amount: '1000',
        hasMetadata: false,
        metadata: null,
        txHash: '0xcreated4',
        timestamp: new Date(1000),
      };

      await expect(
        parser.processEventsInChronologicalOrder([claimedEarly, created])
      ).resolves.toBeUndefined();

      const stream = await prisma.stream.findUnique({ where: { streamId } });
      expect(stream?.status).toBe(StreamStatus.CLAIMED);
      expect(stream?.claimedAt).toEqual(claimedEarly.timestamp);
      expect(stream?.amount).toBe(BigInt('1000'));

      const withdrawals = await prisma.streamWithdrawal.findMany({ where: { streamId } });
      expect(withdrawals).toHaveLength(1);
      expect(withdrawals[0].transactionType).toBe(StreamWithdrawalType.CLAIMED);
    });

    it('should still reject a claim for a stream that was never created', async () => {
      const orphanClaim = {
        type: 'claimed' as const,
        streamId: 505,
        recipient: 'GRECIPIENT',
        amount: '400',
        txHash: '0xorphanclaim',
        timestamp: new Date(500),
      };

      await expect(
        parser.processEventsInChronologicalOrder([orphanClaim])
      ).rejects.toThrow();

      const stream = await prisma.stream.findUnique({ where: { streamId: 505 } });
      expect(stream).toBeNull();
    });

    it('should still reject a metadata update for a stream that was never created', async () => {
      const orphanMetadata = {
        type: 'metadata_updated' as const,
        streamId: 503,
        updater: 'GCREATOR',
        hasMetadata: true,
        metadata: 'ipfs://orphan',
        txHash: '0xorphanmeta',
        timestamp: new Date(500),
      };

      await expect(
        parser.processEventsInChronologicalOrder([orphanMetadata])
      ).rejects.toThrow();

      const stream = await prisma.stream.findUnique({ where: { streamId: 503 } });
      expect(stream).toBeNull();
    });
  });
});

describe('StreamEventParser — deterministic ordering for identical timestamps', () => {
  const sameTime = new Date('2026-04-01T12:00:00Z');
  const earlier = new Date('2026-04-01T11:00:00Z');

  // Pure ordering tests: parseEvent is replaced with a recorder, so no DB is touched.
  function makeParser() {
    const parser = new StreamEventParser({} as PrismaClient);
    const replayed: string[] = [];
    vi.spyOn(parser, 'parseEvent').mockImplementation(async (event) => {
      replayed.push(`${event.type}:${event.streamId}:${event.txHash}`);
    });
    return { parser, replayed };
  }

  const eventA = {
    type: 'claimed' as const,
    streamId: 7,
    recipient: 'GRECIPIENT',
    amount: '10',
    txHash: '0xaaa',
    timestamp: sameTime,
  };
  const eventB = {
    type: 'cancelled' as const,
    streamId: 7,
    creator: 'GCREATOR',
    refundAmount: '0',
    txHash: '0xbbb',
    timestamp: sameTime,
  };
  const eventC = {
    type: 'metadata_updated' as const,
    streamId: 7,
    updater: 'GCREATOR',
    hasMetadata: true,
    metadata: 'ipfs://c',
    txHash: '0xccc',
    timestamp: sameTime,
  };

  it('produces the same replay order regardless of input permutation', async () => {
    const expected = ['claimed:7:0xaaa', 'cancelled:7:0xbbb', 'metadata_updated:7:0xccc'];
    const permutations = [
      [eventA, eventB, eventC],
      [eventC, eventB, eventA],
      [eventB, eventA, eventC],
      [eventC, eventA, eventB],
    ];

    for (const input of permutations) {
      const { parser, replayed } = makeParser();
      await parser.processEventsInChronologicalOrder(input);
      expect(replayed).toEqual(expected);
    }
  });

  it('still orders by timestamp before applying the tie-breaker', async () => {
    const early = { ...eventC, timestamp: earlier, txHash: '0xzzz' };
    const { parser, replayed } = makeParser();

    await parser.processEventsInChronologicalOrder([eventA, early]);

    expect(replayed).toEqual(['metadata_updated:7:0xzzz', 'claimed:7:0xaaa']);
  });

  it('breaks ties on event type and streamId when txHash matches', async () => {
    const sameHashClaim = { ...eventA, txHash: '0xsame', streamId: 9 };
    const sameHashCancel = { ...eventB, txHash: '0xsame', streamId: 3 };
    const sameHashCancelHigh = { ...eventB, txHash: '0xsame', streamId: 8 };

    const first = makeParser();
    await first.parser.processEventsInChronologicalOrder([sameHashClaim, sameHashCancelHigh, sameHashCancel]);
    const second = makeParser();
    await second.parser.processEventsInChronologicalOrder([sameHashCancel, sameHashClaim, sameHashCancelHigh]);

    expect(first.replayed).toEqual(second.replayed);
    expect(first.replayed).toEqual([
      'cancelled:3:0xsame',
      'cancelled:8:0xsame',
      'claimed:9:0xsame',
    ]);
  });

  it('does not mutate the caller-supplied array', async () => {
    const input = [eventC, eventB, eventA];
    const { parser } = makeParser();

    await parser.processEventsInChronologicalOrder(input);

    expect(input).toEqual([eventC, eventB, eventA]);
  });

  it('propagates a replay failure instead of silently skipping later events', async () => {
    const parser = new StreamEventParser({} as PrismaClient);
    const replayed: string[] = [];
    vi.spyOn(parser, 'parseEvent').mockImplementation(async (event) => {
      if (event.txHash === '0xbbb') {
        throw new Error('db unavailable');
      }
      replayed.push(event.txHash);
    });

    await expect(parser.processEventsInChronologicalOrder([eventC, eventB, eventA])).rejects.toThrow(
      'db unavailable'
    );
    expect(replayed).toEqual(['0xaaa']);
  });
});

// ---------------------------------------------------------------------------
// Differential parity: StreamClaim — backend projection vs shared fixture
//
// Shared fixture: backend/src/__tests__/fixtures/streamClaimDifferential.json
// Mirror in contracts: contracts/token-factory/src/stream_claim_differential_test.rs
//
// Known field-name differences between contract and backend:
//   Contract `claimed_amount`  ↔  Backend has no running cumulative field;
//     status transitions to CLAIMED on every claim event regardless of whether
//     the full amount was taken.
//   Contract has no `claimedAt` timestamp — the ledger timestamp at claim time
//     is the closest equivalent; the backend stores it from the event payload.
//   Contract `total_amount - claimed_amount` = remaining; backend does not
//     store remaining separately — it can be derived from the stream `amount`
//     field and the cumulative claimed amount in the contract.
// ---------------------------------------------------------------------------

describe('StreamClaim differential parity — shared fixture', () => {
  beforeEach(async () => {
    await prisma.stream.deleteMany();
  });

  afterEach(async () => {
    await prisma.stream.deleteMany();
  });

  // Scenarios 1-8: regular claim events (partial and full claims)
  const regularFixtures = claimFixtures.filter(
    (f) => f.scenario !== 'cancelled_stream_claim_rejected' &&
           f.scenario !== 'second_partial_claim_incremental'
  );

  for (const fixture of regularFixtures) {
    it(`scenario ${fixture.scenarioId} (${fixture.scenario}): claimedAt, status, and streamId match fixture`, async () => {
      // First create the stream so the claimed event has a parent record.
      await parser.parseCreatedEvent({
        type: 'created',
        streamId: fixture.streamId,
        creator: 'GCREATOR_DIFFERENTIAL',
        recipient: 'GRECIPIENT_DIFFERENTIAL',
        amount: fixture.totalAmount,
        hasMetadata: false,
        txHash: `${fixture.txHash}-create`,
        timestamp: new Date(fixture.startTime * 1000),
      });

      const claimedAt = new Date(fixture.claimedAtISO as string);

      // Apply the claim event from the fixture.
      await parser.parseClaimedEvent({
        type: 'claimed',
        streamId: fixture.streamId,
        recipient: 'GRECIPIENT_DIFFERENTIAL',
        amount: fixture.expectedClaimedAmount,
        txHash: fixture.txHash,
        timestamp: claimedAt,
      });

      const stream = await prisma.stream.findUnique({
        where: { streamId: fixture.streamId },
      });

      expect(stream).toBeDefined();

      // Field-by-field parity assertions.
      expect(stream!.streamId).toBe(fixture.streamId);

      // claimedAt must equal the event timestamp from the fixture.
      expect(stream!.claimedAt).toEqual(claimedAt);

      // status must be CLAIMED after any successful claim event.
      expect(stream!.status).toBe(StreamStatus.CLAIMED);

      // amount (total stream amount) must be preserved unchanged.
      expect(stream!.amount).toEqual(BigInt(fixture.totalAmount));

      // Round-trip: BigInt(fixture.expectedClaimedAmount) must be lossless.
      const fixtureClaimedBigInt = BigInt(fixture.expectedClaimedAmount);
      expect(typeof fixture.expectedClaimedAmount).toBe('string');
      expect(fixtureClaimedBigInt.toString()).toBe(fixture.expectedClaimedAmount);
    });
  }

  it('scenario 9 (cancelled_stream_claim_rejected): cancelled stream retains CANCELLED status, no claimedAt', async () => {
    const fixture = claimFixtures.find((f) => f.scenarioId === 9)!;

    await parser.parseCreatedEvent({
      type: 'created',
      streamId: fixture.streamId,
      creator: 'GCREATOR_DIFFERENTIAL',
      recipient: 'GRECIPIENT_DIFFERENTIAL',
      amount: fixture.totalAmount,
      hasMetadata: false,
      txHash: `${fixture.txHash}-create`,
      timestamp: new Date(fixture.startTime * 1000),
    });

    // Cancel the stream before any claim.
    await parser.parseCancelledEvent({
      type: 'cancelled',
      streamId: fixture.streamId,
      creator: 'GCREATOR_DIFFERENTIAL',
      refundAmount: fixture.totalAmount,
      txHash: `${fixture.txHash}-cancel`,
      timestamp: new Date(fixture.claimAtLedgerTimestamp * 1000),
    });

    const stream = await prisma.stream.findUnique({
      where: { streamId: fixture.streamId },
    });

    expect(stream).toBeDefined();
    expect(stream!.status).toBe(StreamStatus.CANCELLED);
    // No claim event was processed — claimedAt remains null.
    expect(stream!.claimedAt).toBeNull();
    // Stream amount is unchanged.
    expect(stream!.amount).toEqual(BigInt(fixture.totalAmount));
  });

  it('scenario 10 (second_partial_claim_incremental): second claim event updates claimedAt and status correctly', async () => {
    const fixture = claimFixtures.find((f) => f.scenarioId === 10)!;

    await parser.parseCreatedEvent({
      type: 'created',
      streamId: fixture.streamId,
      creator: 'GCREATOR_DIFFERENTIAL',
      recipient: 'GRECIPIENT_DIFFERENTIAL',
      amount: fixture.totalAmount,
      hasMetadata: false,
      txHash: `${fixture.txHash}-create`,
      timestamp: new Date(fixture.startTime * 1000),
    });

    // First partial claim.
    const firstClaimedAt = new Date((fixture as any).firstClaimLedgerTimestamp * 1000);
    await parser.parseClaimedEvent({
      type: 'claimed',
      streamId: fixture.streamId,
      recipient: 'GRECIPIENT_DIFFERENTIAL',
      amount: (fixture as any).firstClaimedAmount,
      txHash: `${fixture.txHash}-first`,
      timestamp: firstClaimedAt,
    });

    // Second partial claim (fixture claimAtLedgerTimestamp).
    const secondClaimedAt = new Date(fixture.claimedAtISO as string);
    await parser.parseClaimedEvent({
      type: 'claimed',
      streamId: fixture.streamId,
      recipient: 'GRECIPIENT_DIFFERENTIAL',
      amount: fixture.expectedClaimedAmount,
      txHash: fixture.txHash,
      timestamp: secondClaimedAt,
    });

    const stream = await prisma.stream.findUnique({
      where: { streamId: fixture.streamId },
    });

    expect(stream).toBeDefined();
    // claimedAt reflects the most-recent claim event (second claim).
    expect(stream!.claimedAt).toEqual(secondClaimedAt);
    expect(stream!.status).toBe(StreamStatus.CLAIMED);
    // Stream total amount is preserved across multiple claim events.
    expect(stream!.amount).toEqual(BigInt(fixture.totalAmount));
  });
});

// ---------------------------------------------------------------------------
// Atomicity — stream lifecycle projection and withdrawal record are applied in
// one database transaction. The fake below commits staged writes only when the
// transaction callback resolves, so a failure leaves no partial state behind.
// ---------------------------------------------------------------------------

function createTransactionalPrisma(options: {
  failStreamUpdate?: boolean;
  failWithdrawal?: boolean;
} = {}) {
  const statuses = new Map<number, string>();
  const withdrawals: Array<Record<string, unknown>> = [];
  const upserts: Array<Record<string, unknown>> = [];

  const $transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
    const stagedStatuses = new Map<number, string>();
    const stagedWithdrawals: Array<Record<string, unknown>> = [];
    const tx = {
      stream: {
        update: vi.fn(async ({ where, data }: any) => {
          if (options.failStreamUpdate) {
            throw new Error('Record to update not found.');
          }
          stagedStatuses.set(where.streamId, data.status);
          return {};
        }),
      },
      streamWithdrawal: {
        upsert: vi.fn(async (args: any) => {
          upserts.push(args);
          if (options.failWithdrawal) {
            throw new Error('withdrawal write failed');
          }
          stagedWithdrawals.push(args.create);
          return args.create;
        }),
      },
    };

    // Throws here on failure, so nothing below is committed.
    const result = await fn(tx);

    stagedStatuses.forEach((status, streamId) => statuses.set(streamId, status));
    withdrawals.push(...stagedWithdrawals);
    return result;
  });

  // Root client exposes only $transaction: any write made outside the
  // transaction callback would throw instead of silently bypassing atomicity.
  const prisma = { $transaction } as unknown as PrismaClient;
  return { prisma, $transaction, statuses, withdrawals, upserts };
}

describe('StreamEventParser — lifecycle + withdrawal transaction', () => {
  it('claimed: status update and withdrawal commit together in one transaction', async () => {
    const { prisma, $transaction, statuses, withdrawals, upserts } = createTransactionalPrisma();
    const parser = new StreamEventParser(prisma);
    const claimedAt = new Date('2026-04-01T00:00:00Z');

    await parser.parseEvent({
      type: 'claimed',
      streamId: 401,
      recipient: 'GRECIPIENT_TX',
      amount: '1000',
      txHash: '0xtx-claim',
      timestamp: claimedAt,
    });

    expect($transaction).toHaveBeenCalledOnce();
    expect(statuses.get(401)).toBe(StreamStatus.CLAIMED);
    expect(withdrawals).toHaveLength(1);
    expect(withdrawals[0]).toMatchObject({
      streamId: 401,
      transactionType: 'CLAIMED',
      amount: 1000n,
      recipient: 'GRECIPIENT_TX',
      txHash: '0xtx-claim',
      timestamp: claimedAt,
    });
    // Replay safety: keyed on (streamId, txHash, transactionType) with a no-op update.
    expect(upserts[0].where).toEqual({
      streamId_txHash_transactionType: {
        streamId: 401,
        txHash: '0xtx-claim',
        transactionType: 'CLAIMED',
      },
    });
    expect(upserts[0].update).toEqual({});
  });

  it('claimed: withdrawal failure rolls back the status update and surfaces the error', async () => {
    const { prisma, statuses, withdrawals } = createTransactionalPrisma({ failWithdrawal: true });
    const parser = new StreamEventParser(prisma);

    await expect(
      parser.parseEvent({
        type: 'claimed',
        streamId: 402,
        recipient: 'GRECIPIENT_TX',
        amount: '1000',
        txHash: '0xtx-claim-fail',
        timestamp: new Date(),
      })
    ).rejects.toThrow('withdrawal write failed');

    expect(statuses.has(402)).toBe(false);
    expect(withdrawals).toHaveLength(0);
  });

  it('claimed: stream update failure prevents the withdrawal and surfaces the error', async () => {
    const { prisma, statuses, withdrawals, upserts } = createTransactionalPrisma({
      failStreamUpdate: true,
    });
    const parser = new StreamEventParser(prisma);

    await expect(
      parser.parseEvent({
        type: 'claimed',
        streamId: 403,
        recipient: 'GRECIPIENT_TX',
        amount: '1000',
        txHash: '0xtx-claim-missing',
        timestamp: new Date(),
      })
    ).rejects.toThrow('Record to update not found.');

    expect(upserts).toHaveLength(0);
    expect(statuses.has(403)).toBe(false);
    expect(withdrawals).toHaveLength(0);
  });

  it('cancelled: status update and refund withdrawal commit together in one transaction', async () => {
    const { prisma, $transaction, statuses, withdrawals } = createTransactionalPrisma();
    const parser = new StreamEventParser(prisma);
    const cancelledAt = new Date('2026-04-02T00:00:00Z');

    await parser.parseEvent({
      type: 'cancelled',
      streamId: 404,
      creator: 'GCREATOR_TX',
      refundAmount: '250',
      txHash: '0xtx-cancel',
      timestamp: cancelledAt,
    });

    expect($transaction).toHaveBeenCalledOnce();
    expect(statuses.get(404)).toBe(StreamStatus.CANCELLED);
    expect(withdrawals).toHaveLength(1);
    expect(withdrawals[0]).toMatchObject({
      streamId: 404,
      transactionType: 'CANCELLED',
      amount: 250n,
      recipient: 'GCREATOR_TX',
      txHash: '0xtx-cancel',
      timestamp: cancelledAt,
    });
  });

  it('cancelled: withdrawal failure rolls back the status update and surfaces the error', async () => {
    const { prisma, statuses, withdrawals } = createTransactionalPrisma({ failWithdrawal: true });
    const parser = new StreamEventParser(prisma);

    await expect(
      parser.parseEvent({
        type: 'cancelled',
        streamId: 405,
        creator: 'GCREATOR_TX',
        refundAmount: '250',
        txHash: '0xtx-cancel-fail',
        timestamp: new Date(),
      })
    ).rejects.toThrow('withdrawal write failed');

    expect(statuses.has(405)).toBe(false);
    expect(withdrawals).toHaveLength(0);
  });

  it('malformed claimed amount is rejected before any transaction is opened', async () => {
    const { prisma, $transaction } = createTransactionalPrisma();
    const parser = new StreamEventParser(prisma);

    await expect(
      parser.parseEvent({
        type: 'claimed',
        streamId: 406,
        recipient: 'GRECIPIENT_TX',
        amount: '1.5',
        txHash: '0xtx-bad-amount',
        timestamp: new Date(),
      })
    ).rejects.toThrow('Invalid stream event amount');

    expect($transaction).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Chronological batch bound — pure unit tests, no real DB required.
//
// Verifies that processEventsInChronologicalOrder rejects oversized batches
// before sorting or persisting anything, and still processes batches at the
// limit.
// ---------------------------------------------------------------------------

describe('StreamEventParser — chronological batch size bound', () => {
  const updateMock = vi.fn().mockResolvedValue({});
  const mockPrisma = {
    stream: { upsert: vi.fn(), update: updateMock },
    streamWithdrawal: { upsert: vi.fn() },
  } as unknown as PrismaClient;

  const parser = new StreamEventParser(mockPrisma);

  const buildMetadataEvents = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      type: 'metadata_updated' as const,
      streamId: 1,
      updater: 'GCREATOR',
      hasMetadata: true,
      metadata: `ipfs://${i}`,
      txHash: `0x${i}`,
      timestamp: new Date(i),
    }));

  beforeEach(() => {
    updateMock.mockClear();
  });

  it('processes a batch exactly at the maximum size', async () => {
    const events = buildMetadataEvents(MAX_CHRONOLOGICAL_BATCH_SIZE);

    await expect(parser.processEventsInChronologicalOrder(events)).resolves.toBeUndefined();
    expect(updateMock).toHaveBeenCalledTimes(MAX_CHRONOLOGICAL_BATCH_SIZE);
  });

  it('rejects a batch one event over the maximum before persisting anything', async () => {
    const events = buildMetadataEvents(MAX_CHRONOLOGICAL_BATCH_SIZE + 1);

    await expect(parser.processEventsInChronologicalOrder(events)).rejects.toThrow(RangeError);
    await expect(parser.processEventsInChronologicalOrder(events)).rejects.toThrow(
      `exceeds maximum of ${MAX_CHRONOLOGICAL_BATCH_SIZE}`
    );
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('accepts an empty batch without persisting anything', async () => {
    await expect(parser.processEventsInChronologicalOrder([])).resolves.toBeUndefined();
    expect(updateMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Concurrent parsers — pure unit tests, no real DB required.
//
// upsert is not atomic, so two parsers racing on the same event can both try
// to insert. The loser gets P2002 and must treat the event as already applied
// instead of failing or applying it again.
// ---------------------------------------------------------------------------

describe('StreamEventParser — concurrent parsers apply an event once', () => {
  const uniqueConflict = () =>
    Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

  const createdEvent = {
    type: 'created' as const,
    streamId: 700,
    creator: 'GCREATOR_CONCURRENT',
    recipient: 'GRECIPIENT_CONCURRENT',
    amount: '1000',
    hasMetadata: false,
    txHash: '0xcreate-concurrent',
    timestamp: new Date('2026-04-01T00:00:00Z'),
  };

  const claimedEvent = {
    type: 'claimed' as const,
    streamId: 700,
    recipient: 'GRECIPIENT_CONCURRENT',
    amount: '1000',
    txHash: '0xclaim-concurrent',
    timestamp: new Date('2026-04-02T00:00:00Z'),
  };

  it('treats a lost withdrawal insert race (P2002) as already applied', async () => {
    const withdrawalUpsert = vi.fn().mockRejectedValue(uniqueConflict());
    const streamUpdate = vi.fn().mockResolvedValue({});
    const parser = new StreamEventParser({
      stream: { update: streamUpdate },
      streamWithdrawal: { upsert: withdrawalUpsert },
    } as unknown as PrismaClient);

    await expect(parser.parseClaimedEvent(claimedEvent)).resolves.toBeUndefined();
    expect(withdrawalUpsert).toHaveBeenCalledOnce();
  });

  it('treats a lost stream creation race (P2002) as already applied', async () => {
    const streamUpsert = vi.fn().mockRejectedValue(uniqueConflict());
    const parser = new StreamEventParser({
      stream: { upsert: streamUpsert },
      streamWithdrawal: { upsert: vi.fn() },
    } as unknown as PrismaClient);

    await expect(parser.parseCreatedEvent(createdEvent)).resolves.toBeUndefined();
    expect(streamUpsert).toHaveBeenCalledOnce();
  });

  it('still surfaces non-conflict failures to the caller', async () => {
    const parser = new StreamEventParser({
      stream: { upsert: vi.fn().mockRejectedValue(new Error('connection lost')) },
      streamWithdrawal: { upsert: vi.fn() },
    } as unknown as PrismaClient);

    await expect(parser.parseCreatedEvent(createdEvent)).rejects.toThrow('connection lost');
  });

  it('still surfaces a non-P2002 withdrawal failure to the caller', async () => {
    const parser = new StreamEventParser({
      stream: { update: vi.fn().mockResolvedValue({}) },
      streamWithdrawal: {
        upsert: vi.fn().mockRejectedValue(Object.assign(new Error('deadlock'), { code: 'P2034' })),
      },
    } as unknown as PrismaClient);

    await expect(parser.parseClaimedEvent(claimedEvent)).rejects.toThrow('deadlock');
  });

  it('resolves both parsers when the same claimed event races between them', async () => {
    // Simulate the race: first insert wins, second hits the unique constraint.
    let inserted = false;
    const withdrawalUpsert = vi.fn(async () => {
      if (inserted) throw uniqueConflict();
      inserted = true;
      return {};
    });
    const shared = {
      stream: { update: vi.fn().mockResolvedValue({}) },
      streamWithdrawal: { upsert: withdrawalUpsert },
    } as unknown as PrismaClient;

    const first = new StreamEventParser(shared);
    const second = new StreamEventParser(shared);

    await expect(
      Promise.all([first.parseEvent(claimedEvent), second.parseEvent(claimedEvent)])
    ).resolves.toEqual([undefined, undefined]);
    expect(withdrawalUpsert).toHaveBeenCalledTimes(2);
  });
});
