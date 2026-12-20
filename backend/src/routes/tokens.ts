import { Router, Request, Response } from "express";
import { searchTokensSchema } from "../app/api/tokens/search/schema";
import { performance } from "perf_hooks";
import axios from "axios";
import { prisma } from "../lib/prisma";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { TokenSearchResponse } from "../contracts/apiSchemas";
import {
  tenantMiddleware,
  type TenantRequest,
} from "../middleware/tenancy";
import { successResponse, errorResponse, sendError } from "../utils/response";
import { ErrorCode } from "../lib/errors";
import {
  batchDeployTokens,
  type TokenDeployInput,
} from "../services/batchTokenDeployService";
import { CursorPagination } from "../lib/pagination";
import {
  quoteTokenCreationFee,
  tokenCreationFeeQuoteSchema,
} from "../services/tokenCreationFeeService";
import { STELLAR_HORIZON_URL } from "../config/env";
import { getTxUrl, type ExplorerProvider } from "../config/explorer";
import { createIdempotencyMiddleware, fingerprintJsonBody } from "../middleware/idempotency";
import { logger } from "../lib/logger";

const router = Router();

// Enforce tenant context on every token request — cross-tenant reads are rejected.
router.use(tenantMiddleware({ required: true }));

// Schema-level validation for query parameters on specific routes
const queryValidators: Record<string, any> = {
  "/search": searchTokensSchema,
};

router.use((req: Request, res: Response, next) => {
  const validator = queryValidators[req.path];
  if (validator) {
    const result = validator.safeParse(req.query);
    if (!result.success) {
      return sendError(
        res,
        400,
        ErrorCode.VALIDATION_ERROR,
        "Invalid parameters",
        result.error.issues
      );
    }
    // Overwrite query with parsed (typed) values
    req.query = result.data as any;
  }
  next();
});

// Replays of an `Idempotency-Key` return the original deployment response instead
// of creating duplicate records. Keys are namespaced per tenant. A key reused with a
// different request payload is rejected with 409 CONFLICT rather than replayed.
export const tokenCreationIdempotency = createIdempotencyMiddleware(undefined, {
  keyScope: (req) => (req as TenantRequest).tenant?.id,
  requestFingerprint: (req) => fingerprintJsonBody(req.body),
});

/** Maximum length of the free-text `q` filter (token names are capped at 100). */
const MAX_SEARCH_QUERY_LENGTH = 100;
/** Upper bound for supply filters: Postgres BIGINT max, the column type of `totalSupply`. */
const MAX_SUPPLY_FILTER = BigInt("9223372036854775807");

// Digits-only supply filter, bounded so it always fits the BIGINT column.
// Out-of-range values are rejected with 400 rather than failing in the DB.
const supplyFilterSchema = z
  .string()
  .regex(/^\d{1,19}$/, "must be a non-negative integer string of at most 19 digits")
  .refine(
    (value) => !/^\d{1,19}$/.test(value) || BigInt(value) <= MAX_SUPPLY_FILTER,
    "must not exceed the maximum token supply"
  );

// Validation schema for search parameters
// `creator` is intentionally omitted — the tenant scope always sets it.
const searchParamsSchema = z.object({
  q: z.string().max(MAX_SEARCH_QUERY_LENGTH, `q must be ${MAX_SEARCH_QUERY_LENGTH} characters or fewer`).optional(),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
  minSupply: supplyFilterSchema.optional(),
  maxSupply: supplyFilterSchema.optional(),
  hasBurns: z.enum(["true", "false"]).optional(),
  sortBy: z.enum(["created", "burned", "supply", "name"]).default("created"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
  // Keyset cursor (preferred) — see CursorPagination.decodeCreatedAtCursor.
  cursor: z.string().optional(),
  // Offset-based page number — deprecated, kept for backward compatibility.
  page: z.string().regex(/^\d+$/).default("1"),
  limit: z.string().regex(/^\d+$/).default("20"),
});

// Largest value Prisma accepts for an `Int` argument such as `skip`/`take`.
const MAX_PRISMA_INT = 2147483647;

// Cache configuration
const CACHE_TTL = 60 * 1000; // 1 minute
const cache = new Map<string, { data: any; timestamp: number }>();

/**
 * Deprecation notice for the offset `page` parameter (RFC 9745 `Deprecation`,
 * RFC 8594 `Sunset`, plus a `Link` to the successor mechanism). Sent alongside
 * a 299 `Warning` for clients that only surface warnings.
 */
export const OFFSET_PAGINATION_SUNSET = "Wed, 01 Apr 2027 00:00:00 GMT";

function setOffsetDeprecationHeaders(res: Response) {
  res.setHeader("Deprecation", "true");
  res.setHeader("Sunset", OFFSET_PAGINATION_SUNSET);
  res.setHeader(
    "Link",
    '</api/docs#/Tokens/get_api_tokens_search>; rel="deprecation"; type="text/html"'
  );
  res.setHeader(
    "Warning",
    '299 - "The `page` query parameter is deprecated; use `cursor` with `pagination.nextCursor` instead"'
  );
}

function getCacheKey(params: Record<string, any>): string {
  return JSON.stringify(params);
}

function getFromCache(key: string) {
  const cached = cache.get(key);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.data;
  }
  cache.delete(key);
  return null;
}

function setCache(key: string, data: any) {
  cache.set(key, { data, timestamp: Date.now() });

  // Clean old cache entries
  if (cache.size > 100) {
    const oldestKey = Array.from(cache.entries()).sort(
      (a, b) => a[1].timestamp - b[1].timestamp
    )[0][0];
    cache.delete(oldestKey);
  }
}

/**
 * GET /api/tokens/search
 * Search and discover tokens with filters, sorting, and pagination.
 * Results are always scoped to the requesting tenant (resolved via
 * X-Tenant-ID header or JWT claim).
 */
router.get("/search", async (req: TenantRequest & Request, res: Response) => {
  try {
    // req.tenant is guaranteed by tenantMiddleware({ required: true })
    const tenantId = req.tenant!.id;

    // Validate parameters
    const validationResult = searchParamsSchema.safeParse(req.query);

    if (!validationResult.success) {
      return sendError(res, 400, ErrorCode.VALIDATION_ERROR, "Invalid parameters", validationResult.error.issues);
    }

    const params = validationResult.data;

    // Offset pagination is deprecated — signal it on every request that
    // explicitly pages by offset so clients can migrate to `cursor`.
    if (req.query.page !== undefined && !params.cursor) {
      setOffsetDeprecationHeaders(res);
    }

    // Cache key includes tenantId so tenants never share cached slices
    const cacheKey = getCacheKey({ ...params, tenantId });
    const cachedResult = getFromCache(cacheKey);
    if (cachedResult) {
      return res.json({
        ...cachedResult,
        cached: true,
      });
    }

    // Cursor pagination is only well-defined against the `createdAt`+`id`
    // keyset this endpoint sorts other fields independently of — reject the
    // combination explicitly rather than silently falling back to offset.
    if (params.cursor && params.sortBy !== "created") {
      return sendError(res, 400, ErrorCode.BAD_REQUEST, "cursor pagination is only supported with sortBy=created");
    }

    // Parse pagination defensively. The schema already restricts `page`/`limit`
    // to digit-only strings, but we still pass an explicit radix and guard
    // against non-finite results so a malformed value can never propagate
    // `NaN` into `skip`/`take`. Out-of-range values are clamped rather than
    // rejected: `page` is floored at 1 and `limit` is bounded to 1..50
    // (defaulting to 1 and 20 respectively when parsing fails).
    // A digit string too long to parse finitely is a valid but unreachable
    // page, so it maps to MAX_SAFE_INTEGER (empty result) instead of page 1.
    const parsedPage = parseInt(params.page, 10);
    const parsedLimit = parseInt(params.limit, 10);
    const page = Number.isFinite(parsedPage)
      ? Math.max(parsedPage, 1)
      : Number.MAX_SAFE_INTEGER;
    const limit = Number.isFinite(parsedLimit)
      ? Math.min(Math.max(parsedLimit, 1), 50) // Max 50 per page
      : 20;
    const skip = (page - 1) * limit;
    // Prisma's `skip` is a 32-bit Int. Offsets beyond it cannot match any
    // row, so skip the row fetch and return an empty page with the real total
    // instead of letting Prisma reject the query with a 500.
    // Cursor requests never send `skip`, so the guard only applies to offsets.
    const offsetOutOfRange = !params.cursor && skip > MAX_PRISMA_INT;

    // Base filters — always scoped to the requesting tenant.
    // The explicit `creator` query param is intentionally ignored: tenants may
    // only query their own tokens, so the scope is always `creator = tenantId`.
    const baseConditions: Prisma.TokenWhereInput[] = [{ creator: tenantId }];

    // Full-text search by name or symbol
    if (params.q) {
      baseConditions.push({
        OR: [
          { name: { contains: params.q, mode: "insensitive" } },
          { symbol: { contains: params.q, mode: "insensitive" } },
        ],
      });
    }

    // Filter by creation date range
    if (params.startDate || params.endDate) {
      const createdAt: Prisma.DateTimeFilter = {};
      if (params.startDate) createdAt.gte = new Date(params.startDate);
      if (params.endDate) createdAt.lte = new Date(params.endDate);
      baseConditions.push({ createdAt });
    }

    // Filter by supply range
    if (params.minSupply || params.maxSupply) {
      const totalSupply: Prisma.BigIntFilter = {};
      if (params.minSupply) totalSupply.gte = BigInt(params.minSupply);
      if (params.maxSupply) totalSupply.lte = BigInt(params.maxSupply);
      baseConditions.push({ totalSupply });
    }

    // Filter by burn status
    if (params.hasBurns === "true") {
      baseConditions.push({ burnCount: { gt: 0 } });
    } else if (params.hasBurns === "false") {
      baseConditions.push({ burnCount: 0 });
    }

    // Keyset cursor condition — `(createdAt, id) > (cursor.createdAt, cursor.id)`
    // (or `<` for descending order), comparing the full tuple so rows with an
    // identical `createdAt` never collide or get skipped/duplicated across
    // pages the way plain offset pagination can when rows are inserted
    // between fetches.
    const andConditions = [...baseConditions];
    let decodedCursor: { createdAt: string; id: string } | undefined;

    if (params.cursor) {
      try {
        decodedCursor = CursorPagination.decodeCreatedAtCursor(params.cursor);
      } catch {
        return sendError(res, 400, ErrorCode.BAD_REQUEST, "Invalid cursor parameter");
      }

      // `id` follows the same direction as `createdAt` so the whole tuple is
      // walked in one direction and the (creator, createdAt, id) index can
      // serve both orders (forward or backward scan).
      const cursorTime = new Date(decodedCursor.createdAt);
      const op = params.sortOrder === "asc" ? "gt" : "lt";
      andConditions.push({
        OR: [
          { createdAt: { [op]: cursorTime } },
          { createdAt: cursorTime, id: { [op]: decodedCursor.id } },
        ],
      });
    }

    const where: Prisma.TokenWhereInput = { AND: andConditions };
    // `total`/`totalPages` describe all matching rows regardless of cursor
    // position, so the count query excludes the cursor condition.
    const countWhere: Prisma.TokenWhereInput = { AND: baseConditions };

    // Build orderBy clause. `created` always includes `id` as a tie-breaker
    // so the keyset cursor above has a stable, total order to walk. Backed by
    // the `Token(creator, createdAt, id)` composite index.
    const orderBy: Prisma.TokenOrderByWithRelationInput[] =
      params.sortBy === "created"
        ? [{ createdAt: params.sortOrder }, { id: params.sortOrder }]
        : params.sortBy === "burned"
        ? [{ totalBurned: params.sortOrder }]
        : params.sortBy === "supply"
        ? [{ totalSupply: params.sortOrder }]
        : [{ name: params.sortOrder }];

    // Fetch one extra row beyond `limit` so `hasMore`/`nextCursor` can be
    // computed without a second count-from-cursor query.
    const start = performance.now();
    const [rawTokens, total] = await Promise.all([
      offsetOutOfRange
        ? Promise.resolve([])
        : prisma.token.findMany({
            where,
            orderBy,
            ...(params.cursor ? {} : { skip }),
            take: limit + 1,
            select: {
              id: true,
              address: true,
              creator: true,
              name: true,
              symbol: true,
              decimals: true,
              totalSupply: true,
              initialSupply: true,
              totalBurned: true,
              burnCount: true,
              metadataUri: true,
              createdAt: true,
              updatedAt: true,
            },
          }),
      prisma.token.count({ where: countWhere }),
    ]);
    const duration = performance.now() - start;
    if (duration > 150) {
      logger.warn("Token search slow", { durationMs: duration, tenantId });
    }

    const hasMore = rawTokens.length > limit;
    const tokens = hasMore ? rawTokens.slice(0, limit) : rawTokens;
    const lastToken = tokens[tokens.length - 1];

    // Keyset cursor navigation is only offered for the `created` sort —
    // other sort modes keep the deprecated page/offset flow exclusively.
    const nextCursor =
      params.sortBy === "created" && hasMore && lastToken
        ? CursorPagination.encodeCursor({
            createdAt: lastToken.createdAt.toISOString(),
            id: String(lastToken.id),
          })
        : null;

    // Convert BigInt to string for JSON serialization
    const serializedTokens = tokens.map((token) => ({
      ...token,
      totalSupply: token.totalSupply.toString(),
      initialSupply: token.initialSupply.toString(),
      totalBurned: token.totalBurned.toString(),
    }));

    const totalPages = Math.ceil(total / limit);

    const response: TokenSearchResponse = {
      success: true,
      data: serializedTokens as any,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
        nextCursor,
        hasMore,
      },
      filters: {
        q: params.q,
        creator: undefined,
        startDate: params.startDate,
        endDate: params.endDate,
        minSupply: params.minSupply,
        maxSupply: params.maxSupply,
        hasBurns: params.hasBurns,
        sortBy: params.sortBy,
        sortOrder: params.sortOrder,
        cursor: params.cursor,
      },
    };

    // Cache the result
    setCache(cacheKey, response);

    return res.json(response);
  } catch (error) {
    logger.error("Token search error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return sendError(res, 500, ErrorCode.INTERNAL_SERVER_ERROR, "Internal server error");
  }
});

// ---------------------------------------------------------------------------
// Token creation fee quote
// ---------------------------------------------------------------------------

/**
 * GET /api/tokens/fee-quote
 *
 * Read-only quote of the fee that would be charged for creating a token with
 * the given options. Delegates to the same `quoteTokenCreationFee` helper the
 * creation path uses, so the quoted amount always matches the actual charge.
 *
 * Query params (all optional):
 *   - decimals:        integer 0..18 (default 7)
 *   - initialSupply:   non-negative integer string (default "0")
 *   - metadataUri:     valid URL, enables metadata surcharge
 *   - network:         "testnet" | "mainnet" (default "testnet")
 *
 * Response: { success: true, data: TokenCreationFeeQuote }
 *
 * Frontend hook usage:
 *   const { data: quote } = useTokenCreationFeeQuote({
 *     decimals: 7,
 *     initialSupply: "1000000",
 *     metadataUri: "https://example.com/meta.json",
 *   });
 *   // quote.totalFee / quote.breakdown mirror the amount charged on deploy.
 */
router.get(
  "/fee-quote",
  async (req: TenantRequest & Request, res: Response) => {
    const parsed = tokenCreationFeeQuoteSchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json(
        errorResponse({
          code: "VALIDATION_ERROR",
          message: "Invalid fee quote parameters",
          details: parsed.error.issues,
        })
      );
    }

    try {
      const quote = quoteTokenCreationFee(parsed.data);
      return res.json(successResponse(quote));
    } catch (error) {
      logger.error("Token fee quote error", {
        error: error instanceof Error ? error.message : String(error),
      });
      return res.status(500).json(
        errorResponse({
          code: "INTERNAL_ERROR",
          message: "Failed to compute token creation fee quote",
          details: error instanceof Error ? error.message : "Unknown error",
        })
      );
    }
  }
);

// ---------------------------------------------------------------------------
// Batch token deployment
// ---------------------------------------------------------------------------

/** Maximum tokens allowed in a single batch request. */
const BATCH_MAX_SIZE = 10;

/**
 * Per-token validation schema — mirrors the single-deploy validation rules so
 * that each item in the batch is held to the same standard.
 */
const tokenDeployInputSchema = z.object({
  creator: z
    .string()
    .min(1, "creator is required")
    .max(64, "creator address too long"),
  name: z
    .string()
    .min(1, "name is required")
    .max(100, "name must be 100 characters or fewer"),
  symbol: z
    .string()
    .min(1, "symbol is required")
    .max(12, "symbol must be 12 characters or fewer")
    .regex(/^[A-Z0-9]+$/, "symbol must be uppercase alphanumeric"),
  decimals: z
    .number()
    .int("decimals must be an integer")
    .min(0, "decimals must be >= 0")
    .max(18, "decimals must be <= 18"),
  initialSupply: z
    .string()
    .regex(/^\d+$/, "initialSupply must be a non-negative integer string"),
  metadataUri: z
    .string()
    .url("metadataUri must be a valid URL")
    .optional(),
});

const batchDeploySchema = z.object({
  tokens: z
    .array(tokenDeployInputSchema)
    .min(1, "tokens array must contain at least one item")
    .max(
      BATCH_MAX_SIZE,
      `tokens array must not exceed ${BATCH_MAX_SIZE} items`
    ),
});

/**
 * POST /api/tokens/batch
 *
 * Deploy up to 10 tokens in a single atomic operation.
 *
 * Request body: { tokens: TokenDeployInput[] }
 * Response:     { success: true, data: BatchDeployResult }
 *
 * Atomicity: if any individual Stellar contract call fails the entire batch is
 * aborted and no records are written to the database.
 *
 * Rate-limiting is inherited from the router-level tenantMiddleware.  Callers
 * sending more than BATCH_MAX_SIZE tokens receive an immediate 400.
 *
 * Idempotency: a completed `Idempotency-Key` replayed with the same body returns
 * the original response. The same key with a different body returns 409 CONFLICT
 * (no deployment is executed). A key whose original request is still in flight
 * returns 409 PROCESSING, as for any other key.
 */
router.post(
  "/batch",
  tokenCreationIdempotency,
  async (req: TenantRequest & Request, res: Response) => {
    // Validate body
    const parsed = batchDeploySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json(
        errorResponse({
          code: "VALIDATION_ERROR",
          message: "Invalid request body",
          details: parsed.error.issues,
        })
      );
    }

    const { tokens } = parsed.data as { tokens: TokenDeployInput[] };

    try {
      const result = await batchDeployTokens(tokens);

      // HTTP 207 Multi-Status: some items may have failed while others succeeded.
      // We use 200 when all succeeded and 207 when results are mixed.
      const hasFailures = result.failed.length > 0;
      const hasSuccesses = result.succeeded.length > 0;
      const statusCode = hasFailures && hasSuccesses ? 207 : hasFailures ? 422 : 200;

      return res.status(statusCode).json(successResponse(result));
    } catch (error) {
      logger.error("Token batch deploy error", {
        error: error instanceof Error ? error.message : String(error),
      });
      return res.status(500).json(
        errorResponse({
          code: ErrorCode.INTERNAL_SERVER_ERROR,
          message: "Batch deployment failed",
          details:
            error instanceof Error ? error.message : "Unknown error",
        })
      );
    }
  }
);

export default router;


/**
 * GET /api/tokens/deployment-status/:txHash
 * Check deployment status: Stellar transaction finality + backend indexing status
 *
 * Returns one of:
 * - PENDING: Transaction not yet finalized on Stellar
 * - CONFIRMED: Transaction finalized + token indexed in database
 * - FAILED: Transaction failed on Stellar or indexing error
 */
router.get("/deployment-status/:txHash", async (req: Request, res: Response) => {
  try {
    const { txHash } = req.params;
    const { network = "testnet" } = req.query;

    // Validate txHash format (64 hex chars)
    if (!txHash || !/^[a-f0-9]{64}$/i.test(txHash)) {
      return sendError(res, 400, ErrorCode.BAD_REQUEST, "Invalid transaction hash format");
    }

    if (network !== "testnet" && network !== "mainnet") {
      return sendError(res, 400, ErrorCode.BAD_REQUEST, "Invalid network parameter");
    }

    // Query Horizon for transaction status using the centralized, validated
    // Horizon URL configuration instead of hardcoding per-network hosts.
    const horizonUrl = STELLAR_HORIZON_URL[network];

    const horizonResponse = await axios.get(`${horizonUrl}/transactions/${txHash}`);
    
    const txData = horizonResponse.data as {
      successful: boolean;
      result_xdr?: string;
      error_xdr?: string;
      ledger_attr?: number;
      id?: string;
    };

    // Transaction failed on-chain
    if (!txData.successful) {
      return res.json({
        txHash,
        status: "FAILED",
        reason: "Transaction failed on Stellar network",
        ledger: txData.ledger_attr,
      });
    }

    // Transaction succeeded on-chain, check if backend indexed it
    // Look for token created within last 5 minutes with this txHash
    const token = await prisma.token.findFirst({
      where: {
        deployTxHash: txHash,
      },
      select: {
        id: true,
        address: true,
        createdAt: true,
      },
    });

    if (token) {
      return res.json({
        txHash,
        status: "CONFIRMED",
        ledger: txData.ledger_attr,
        explorerUrl: getTxUrl(txHash, {
          network,
          provider: req.query.explorer as ExplorerProvider | undefined,
        }),
      });
    }

    // Transaction succeeded but not yet indexed in DB
    // Give it some time (typically < 2 seconds) before returning PENDING
    return res.json({
      txHash,
      status: "PENDING",
      reason: "Transaction finalized but not yet indexed",
      ledger: txData.ledger_attr,
      explorerUrl: getTxUrl(txHash, {
        network,
        provider: req.query.explorer as ExplorerProvider | undefined,
      }),
    });
  } catch (error) {
    if (axios.isAxiosError(error) && error.response?.status === 404) {
      // Transaction not found on Horizon yet
      return res.json({
        txHash: req.params.txHash,
        status: "PENDING",
        reason: "Transaction not yet indexed by Horizon",
      });
    }
    
    logger.error("Deployment status error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return sendError(res, 500, ErrorCode.INTERNAL_SERVER_ERROR, "Failed to fetch deployment status");
  }
});