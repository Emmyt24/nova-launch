/**
 * GraphQL resolvers.
 *
 * All resolvers are read-only (Query only). BigInt values from Prisma are
 * converted to strings before returning so JSON serialisation is lossless.
 *
 * Pagination: `limit` is capped at 100; `offset` defaults to 0. The Relay
 * `*Connection` resolvers use `first` / `after` instead — see ./connection.ts.
 *
 * Error-sanitization convention
 * -----------------------------
 * Every resolver in this file that touches `prisma` wraps its body in
 * `try { ... } catch (err) { handleDbError(<name>, err) }`. `handleDbError`
 * logs the real error server-side and re-throws a generic
 * `GraphQLError("Internal server error")`, so raw Prisma / driver errors
 * (which can disclose schema, table and connection details) never reach a
 * GraphQL client. New Query / field resolvers that read from the database are
 * expected to follow the same pattern — see `handleDbError` below for the
 * rationale and the one deliberate exception (Subscription resolvers).
 */

import { GraphQLError } from "graphql";
import { ProposalType } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { logger } from "../lib/logger";
import { eventBus, EventBus } from "../services/eventBus";
import {
  LEADERBOARD_UPDATED_TOPIC,
  TimePeriod,
  registerLeaderboardSubscriber,
  type LeaderboardKind,
  type LeaderboardUpdatedPayload,
} from "../services/leaderboardService";
import {
  ConnectionArgs,
  buildConnection,
  connectionQueryArgs,
} from "./connection";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MAX_LIMIT = 100;

function paginate(args: { limit?: number | null; offset?: number | null }) {
  return {
    take: Math.min(args.limit ?? 20, MAX_LIMIT),
    skip: args.offset ?? 0,
  };
}

/**
 * Log the real error server-side and throw a sanitized client-facing error.
 *
 * Convention (enforced by review, covered by resolvers.test.ts):
 *   EVERY resolver that calls `prisma` MUST catch and route through this helper:
 *
 *       async myResolver(_, args) {
 *         try {
 *           return await prisma.thing.findMany(...);
 *         } catch (err) {
 *           handleDbError("myResolver", err);
 *         }
 *       }
 *
 * Why: Prisma / pg errors embed internal detail — table and column names,
 * constraint names, connection strings, and full stack traces. Throwing them
 * straight out of a resolver leaks that detail to every GraphQL client. This
 * helper records the real error (message + stack) via the server logger and
 * replaces it with an opaque `GraphQLError("Internal server error")` that
 * carries no internal information. Never `throw err` (or a `new GraphQLError`
 * built from `err.message`) directly from a resolver.
 *
 * Deliberate exception: the `Subscription` resolvers below do NOT wrap through
 * here — their `subscribe`/`resolve` functions only bridge the in-process
 * `eventBus` and map payload shapes; they never touch `prisma`, so there is no
 * database error to sanitize. Any subscription resolver that starts querying
 * the database must adopt the same try/catch + `handleDbError` pattern.
 */
function handleDbError(resolver: string, err: unknown): never {
  logger.error(`GraphQL resolver error in ${resolver}`, {
    error: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  });
  throw new GraphQLError("Internal server error");
}

/** Recursively convert BigInt values to strings for JSON safety. */
export function bigintToString<T>(obj: T): T {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === "bigint") return obj.toString() as unknown as T;
  if (Array.isArray(obj)) return obj.map(bigintToString) as unknown as T;
  if (typeof obj === "object") {
    return Object.fromEntries(
      Object.entries(obj as Record<string, unknown>).map(([k, v]) => [
        k,
        bigintToString(v),
      ])
    ) as T;
  }
  return obj;
}

/**
 * Shared implementation for Relay connection resolvers. Argument validation
 * errors (bad `first` / `after`) are surfaced to the client as-is; only
 * database errors are sanitized through `handleDbError`.
 */
/**
 * Minimal structural view of a Prisma model delegate used by
 * `resolveConnection`. Declared with `unknown`-typed query arguments so the
 * concrete Prisma delegates (whose argument types are far richer) are
 * assignable without an `as any` cast, while still type-checking the call
 * sites below.
 */
interface ConnectionDelegate<T extends { id: string }> {
  findMany: (q: unknown) => Promise<T[]>;
  count: (q: unknown) => Promise<number>;
}

async function resolveConnection<T extends { id: string }>(
  resolver: string,
  args: ConnectionArgs,
  where: Record<string, unknown>,
  delegate: ConnectionDelegate<T>
) {
  const { first, ...query } = connectionQueryArgs(args);
  try {
    const [rows, totalCount] = await Promise.all([
      delegate.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        ...query,
      }),
      delegate.count({ where }),
    ]);
    return buildConnection(
      bigintToString(rows),
      first,
      args.after != null,
      totalCount
    );
  } catch (err) {
    handleDbError(resolver, err);
  }
}

// ---------------------------------------------------------------------------
// Subscription infrastructure
// ---------------------------------------------------------------------------

/**
 * eventBus topic names backing each GraphQL subscription field.
 *
 * Subscriptions only *consume* these topics — production of the events lives in
 * the domain services / event listeners that already own the eventBus.
 */
export const SUBSCRIPTION_TOPICS = {
  tokenDeployed: "token.deployed",
  burnExecuted: "burn.executed",
  proposalStatusChanged: "governance.proposal.statusChanged",
  proposalVoteCast: "governance.proposal.voteCast",
  vaultMatured: "vault.matured",
  leaderboardUpdated: LEADERBOARD_UPDATED_TOPIC,
} as const;

/** GraphQL `LeaderboardType` enum value <-> the leaderboardService's internal kind string. */
const LEADERBOARD_TYPE_TO_KIND: Record<string, LeaderboardKind> = {
  MOST_BURNED: "most-burned",
  MOST_ACTIVE: "most-active",
  NEWEST: "newest",
  LARGEST_SUPPLY: "largest-supply",
  MOST_BURNERS: "most-burners",
};

const KIND_TO_LEADERBOARD_TYPE: Record<LeaderboardKind, string> =
  Object.fromEntries(
    Object.entries(LEADERBOARD_TYPE_TO_KIND).map(([gqlType, kind]) => [
      kind,
      gqlType,
    ])
  ) as Record<LeaderboardKind, string>;

/**
 * Context attached to a subscription operation. `tenant` is resolved from the
 * connection JWT during the graphql-ws `connection_init` handshake (see
 * graphql/index.ts). It is undefined only for unauthenticated connections,
 * which never receive any events.
 *
 * The full handshake contract — where the JWT is read from in the
 * `connection_init` payload, that `tenantId` / `tenant_id` populates
 * `tenant.id`, how a missing/invalid/expired token is rejected (4403 close,
 * zero events), and the requirement that this path stay compatible with
 * `TokenService.generateTokenPair` — is documented on
 * `resolveTenantFromConnectionParams` in graphql/index.ts. Keep the two in
 * sync; the executable spec is
 * src/graphql/__tests__/subscriptions.integration.test.ts.
 */
export interface SubscriptionContext {
  tenant?: { id: string; name?: string };
}

/** Shared shape: every event payload carries the owning token's creator so the
 *  bus stream can be tenant scoped consistently with the REST/Query layer
 *  (where `tenant.id === creator`). */
interface TenantScopedPayload {
  creatorAddress: string;
}

export interface TokenDeployedPayload extends TenantScopedPayload {
  tokenAddress: string;
  name: string;
  symbol: string;
  totalSupply: string | bigint;
  txHash: string;
  timestamp: string;
}

export interface BurnExecutedPayload extends TenantScopedPayload {
  tokenAddress: string;
  amount: string | bigint;
  burnedBy: string;
  isAdminBurn: boolean;
  txHash: string;
  timestamp: string;
}

export interface ProposalStatusChangedPayload extends TenantScopedPayload {
  proposalId: number;
  tokenAddress: string;
  status: string;
  previousStatus?: string | null;
  txHash: string;
  timestamp: string;
}

export interface ProposalVoteCastPayload extends TenantScopedPayload {
  proposalId: number;
  tokenAddress: string;
  voter: string;
  support: boolean;
  weight: string | bigint;
  votesFor: string | bigint;
  votesAgainst: string | bigint;
  reason?: string | null;
  txHash: string;
  timestamp: string;
}

export interface VaultMaturedPayload extends TenantScopedPayload {
  vaultId: number;
  recipientAddress: string;
  amount: string | bigint;
  txHash: string;
  timestamp: string;
}

/**
 * Tenant scope check. An event belongs to a subscriber's tenant when the
 * event's creator address equals the tenant id — the same rule the REST token
 * routes enforce (`where.creator = tenantId`). Connections without a resolved
 * tenant receive nothing.
 */
function tenantOwnsEvent(
  ctx: SubscriptionContext | undefined,
  payload: TenantScopedPayload
): boolean {
  if (!ctx?.tenant?.id) return false;
  return payload.creatorAddress === ctx.tenant.id;
}

/**
 * Bridge an eventBus topic to a GraphQL `AsyncIterableIterator`.
 *
 * Each delivered payload must pass `filter` — used for both tenant scoping and
 * the per-subscription argument filters. The underlying bus subscription is
 * torn down automatically when the consumer stops iterating (client disconnect
 * or `unsubscribe`), preventing handler leaks.
 *
 * `bus` is injectable so resolvers can be unit tested against a fresh EventBus.
 * `onClose` runs once when the consumer disconnects — used by subscriptions
 * that need extra teardown beyond the bus subscription itself (e.g.
 * `leaderboardUpdated` deregistering its (type, period) interest).
 */
export function eventBusAsyncIterator<T>(
  topic: string,
  filter: (payload: T) => boolean,
  bus: EventBus = eventBus,
  onClose?: () => void
): AsyncIterableIterator<T> {
  const queue: T[] = [];
  const pending: Array<(result: IteratorResult<T>) => void> = [];
  let closed = false;

  const subscription = bus.subscribe<T>(topic, (event) => {
    if (closed) return;
    if (!filter(event.payload)) return;
    const next = pending.shift();
    if (next) {
      next({ value: event.payload, done: false });
    } else {
      queue.push(event.payload);
    }
  });

  function close(): void {
    if (closed) return;
    closed = true;
    subscription.unsubscribe();
    onClose?.();
    while (pending.length) {
      pending.shift()!({ value: undefined as never, done: true });
    }
  }

  return {
    next(): Promise<IteratorResult<T>> {
      if (queue.length) {
        return Promise.resolve({ value: queue.shift()!, done: false });
      }
      if (closed) {
        return Promise.resolve({ value: undefined as never, done: true });
      }
      return new Promise((resolve) => pending.push(resolve));
    },
    return(): Promise<IteratorResult<T>> {
      close();
      return Promise.resolve({ value: undefined as never, done: true });
    },
    throw(err?: unknown): Promise<IteratorResult<T>> {
      close();
      return Promise.reject(err);
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

// ---------------------------------------------------------------------------
// Resolvers
// ---------------------------------------------------------------------------

export const resolvers = {
  Query: {
    // ── Token ───────────────────────────────────────────────────────────────

    /** Fetch a single token by its on-chain address. */
    async token(_: unknown, args: { address: string }) {
      try {
        const row = await prisma.token.findUnique({
          where: { address: args.address },
        });
        return row ? bigintToString(row) : null;
      } catch (err) {
        handleDbError("token", err);
      }
    },

    /** List tokens, optionally filtered by creator. */
    async tokens(
      _: unknown,
      args: { creator?: string; limit?: number; offset?: number }
    ) {
      try {
        const rows = await prisma.token.findMany({
          where: args.creator ? { creator: args.creator } : undefined,
          orderBy: { createdAt: "desc" },
          ...paginate(args),
        });
        return bigintToString(rows);
      } catch (err) {
        handleDbError("tokens", err);
      }
    },

    /** Relay connection over tokens, optionally filtered by creator. */
    async tokensConnection(
      _: unknown,
      args: ConnectionArgs & { creator?: string }
    ) {
      return resolveConnection(
        "tokensConnection",
        args,
        args.creator ? { creator: args.creator } : {},
        prisma.token
      );
    },

    // ── Stream ──────────────────────────────────────────────────────────────

    /** Fetch a single stream by its on-chain streamId. */
    async stream(_: unknown, args: { streamId: number }) {
      try {
        const row = await prisma.stream.findUnique({
          where: { streamId: args.streamId },
        });
        return row ? bigintToString(row) : null;
      } catch (err) {
        handleDbError("stream", err);
      }
    },

    /** List streams with optional creator / recipient / status filters. */
    async streams(
      _: unknown,
      args: {
        creator?: string;
        recipient?: string;
        status?: string;
        limit?: number;
        offset?: number;
      }
    ) {
      try {
        const where: Record<string, unknown> = {};
        if (args.creator) where.creator = args.creator;
        if (args.recipient) where.recipient = args.recipient;
        if (args.status) where.status = args.status;

        const rows = await prisma.stream.findMany({
          where,
          orderBy: { createdAt: "desc" },
          ...paginate(args),
        });
        return bigintToString(rows);
      } catch (err) {
        handleDbError("streams", err);
      }
    },

    /** Relay connection over streams with optional filters. */
    async streamsConnection(
      _: unknown,
      args: ConnectionArgs & {
        creator?: string;
        recipient?: string;
        status?: string;
      }
    ) {
      const where: Record<string, unknown> = {};
      if (args.creator) where.creator = args.creator;
      if (args.recipient) where.recipient = args.recipient;
      if (args.status) where.status = args.status;
      return resolveConnection(
        "streamsConnection",
        args,
        where,
        prisma.stream
      );
    },

    // ── Governance ──────────────────────────────────────────────────────────

    /** Fetch a single proposal by its on-chain proposalId. */
    async proposal(_: unknown, args: { proposalId: number }) {
      try {
        const row = await prisma.proposal.findUnique({
          where: { proposalId: args.proposalId },
        });
        return row ? bigintToString(row) : null;
      } catch (err) {
        handleDbError("proposal", err);
      }
    },

    /** List proposals with optional filters. */
    async proposals(
      _: unknown,
      args: {
        tokenId?: string;
        proposer?: string;
        status?: string;
        proposalType?: string;
        limit?: number;
        offset?: number;
      }
    ) {
      try {
        const where: Record<string, unknown> = {};
        if (args.tokenId) where.tokenId = args.tokenId;
        if (args.proposer) where.proposer = args.proposer;
        if (args.status) where.status = args.status;
        if (args.proposalType) where.proposalType = args.proposalType;

        const rows = await prisma.proposal.findMany({
          where,
          orderBy: { createdAt: "desc" },
          ...paginate(args),
        });
        return bigintToString(rows);
      } catch (err) {
        handleDbError("proposals", err);
      }
    },

    /**
     * Current FIFO execution queue: queued proposals ordered by queue time.
     *
     * Proposals of the same `proposalType` execute in the order they were
     * queued (FIFO); different types are independent. The returned list is
     * ordered by `createdAt` ascending so the array index is the execution
     * position within each type. Optionally narrowed to one `proposalType`.
     */
    async governanceQueue(_: unknown, args: { proposalType?: string }) {
      try {
        const where: Record<string, unknown> = { status: "QUEUED" };
        if (args.proposalType) where.proposalType = args.proposalType;

        const rows = await prisma.proposal.findMany({
          where,
          orderBy: { createdAt: "asc" },
        });
        return bigintToString(rows);
      } catch (err) {
        handleDbError("governanceQueue", err);
      }
    },
  },

  // ── Subscriptions (real-time events via eventBus) ─────────────────────────
  //
  // Each field exposes a `subscribe` returning an AsyncIterable backed by the
  // eventBus, and a `resolve` that maps the raw payload to the GraphQL shape
  // (BigInt → String for JSON safety). Filters combine tenant scoping with the
  // optional per-subscription argument.

  Subscription: {
    tokenDeployed: {
      subscribe: (
        _root: unknown,
        args: { creatorAddress?: string | null },
        ctx: SubscriptionContext
      ) =>
        eventBusAsyncIterator<TokenDeployedPayload>(
          SUBSCRIPTION_TOPICS.tokenDeployed,
          (p) =>
            tenantOwnsEvent(ctx, p) &&
            (!args.creatorAddress || p.creatorAddress === args.creatorAddress)
        ),
      resolve: (payload: TokenDeployedPayload) => bigintToString(payload),
    },

    burnExecuted: {
      subscribe: (
        _root: unknown,
        args: { tokenAddress?: string | null },
        ctx: SubscriptionContext
      ) =>
        eventBusAsyncIterator<BurnExecutedPayload>(
          SUBSCRIPTION_TOPICS.burnExecuted,
          (p) =>
            tenantOwnsEvent(ctx, p) &&
            (!args.tokenAddress || p.tokenAddress === args.tokenAddress)
        ),
      resolve: (payload: BurnExecutedPayload) => bigintToString(payload),
    },

    proposalStatusChanged: {
      subscribe: (
        _root: unknown,
        args: { tokenAddress?: string | null },
        ctx: SubscriptionContext
      ) =>
        eventBusAsyncIterator<ProposalStatusChangedPayload>(
          SUBSCRIPTION_TOPICS.proposalStatusChanged,
          (p) =>
            tenantOwnsEvent(ctx, p) &&
            (!args.tokenAddress || p.tokenAddress === args.tokenAddress)
        ),
      resolve: (payload: ProposalStatusChangedPayload) =>
        bigintToString(payload),
    },

    proposalVoteCast: {
      subscribe: (
        _root: unknown,
        args: { proposalId?: number | null },
        ctx: SubscriptionContext
      ) =>
        eventBusAsyncIterator<ProposalVoteCastPayload>(
          SUBSCRIPTION_TOPICS.proposalVoteCast,
          (p) =>
            tenantOwnsEvent(ctx, p) &&
            (args.proposalId == null || p.proposalId === args.proposalId)
        ),
      resolve: (payload: ProposalVoteCastPayload) => bigintToString(payload),
    },

    vaultMatured: {
      subscribe: (
        _root: unknown,
        args: { recipientAddress?: string | null },
        ctx: SubscriptionContext
      ) =>
        eventBusAsyncIterator<VaultMaturedPayload>(
          SUBSCRIPTION_TOPICS.vaultMatured,
          (p) =>
            tenantOwnsEvent(ctx, p) &&
            (!args.recipientAddress ||
              p.recipientAddress === args.recipientAddress)
        ),
      resolve: (payload: VaultMaturedPayload) => bigintToString(payload),
    },

    // Leaderboard ranking is global, not tenant-scoped — every connected
    // client sees the same top-100 list, debounced upstream by
    // leaderboardService (see scheduleLeaderboardBroadcast).
    leaderboardUpdated: {
      subscribe: (
        _root: unknown,
        args: { type?: string | null; period?: string | null }
      ) => {
        const kind = LEADERBOARD_TYPE_TO_KIND[args.type ?? "MOST_BURNED"];
        const period = (args.period ?? "7d") as TimePeriod;
        const unregister = registerLeaderboardSubscriber(kind, period);

        return eventBusAsyncIterator<LeaderboardUpdatedPayload>(
          SUBSCRIPTION_TOPICS.leaderboardUpdated,
          (p) => p.type === kind && p.period === period,
          eventBus,
          unregister
        );
      },
      resolve: (payload: LeaderboardUpdatedPayload) => ({
        type: KIND_TO_LEADERBOARD_TYPE[payload.type],
        period: payload.period,
        updatedAt: payload.updatedAt,
        entries: payload.entries.map((entry) => ({
          rank: entry.rank,
          tokenAddress: entry.token.address,
          tokenName: entry.token.name,
          tokenSymbol: entry.token.symbol,
          metric: entry.metric,
        })),
      }),
    },
  },

  // ── Field resolvers (nested relations) ────────────────────────────────────

  Token: {
    /** Lazy-load burn records for a token. */
    async burnRecords(
      parent: { id: string },
      args: { limit?: number; offset?: number }
    ) {
      try {
        const rows = await prisma.burnRecord.findMany({
          where: { tokenId: parent.id },
          orderBy: { timestamp: "desc" },
          ...paginate(args),
        });
        return bigintToString(rows);
      } catch (err) {
        handleDbError("burnRecords", err);
      }
    },
  },

  Proposal: {
    /** Lazy-load votes for a proposal. */
    async votes(
      parent: { id: string },
      args: { limit?: number; offset?: number }
    ) {
      try {
        const rows = await prisma.vote.findMany({
          where: { proposalId: parent.id },
          orderBy: { timestamp: "desc" },
          ...paginate(args),
        });
        return bigintToString(rows);
      } catch (err) {
        handleDbError("votes", err);
      }
    },

    /**
     * 0-based position of this proposal in the FIFO execution queue for its
     * type. Computed as the number of QUEUED proposals of the same
     * `proposalType` queued before it. Returns null unless the proposal is
     * itself QUEUED.
     */
    async queuePosition(parent: {
      status: string;
      proposalType: string;
      createdAt: Date | string;
    }) {
      try {
        if (parent.status !== "QUEUED") return null;
        const ahead = await prisma.proposal.count({
          where: {
            status: "QUEUED",
            proposalType: parent.proposalType as ProposalType,
            createdAt: { lt: new Date(parent.createdAt) },
          },
        });
        return ahead;
      } catch (err) {
        handleDbError("queuePosition", err);
      }
    },
  },
};
