import { Router } from "express";
import { createHash } from "crypto";
import { z } from "zod";
import { Database } from "../../config/database";
import { authenticateAdmin, requireRole } from "../../middleware/auth";
import { successResponse, errorResponse } from "../../utils/response";
import { parseLimit, parseNonNegativeInt } from "../../utils/pagination";
import { getCorrelationId, getRequestId } from "../../lib/async-context";
import { previewAuditRetention } from "../../services/auditRetentionJob";
import { runStreamReconciliation } from "../../services/streamReconciliation";
import { checkProjectionConsistency } from "../../services/projectionConsistency";
import { getTenantId } from "../../lib/tenant-context";

const router = Router();

export const DEFAULT_AUDIT_PAGE_SIZE = 50;
export const MAX_AUDIT_PAGE_SIZE = 200;
// Upper bound on rows returned by the export endpoint in one response.
export const MAX_AUDIT_EXPORT_ROWS = 10000;

const requireAuditAccess = requireRole("admin", "super_admin");

const MAX_AUDIT_CURSOR_LENGTH = 512;

/**
 * Opaque cursor for keyset pagination over the (timestamp desc, id desc) ordering: the position
 * of the last row of a page. Unlike an offset, it does not shift when rows are inserted while a
 * client is paging.
 */
function encodeAuditCursor(log: { timestamp: Date | string; id: string }): string | null {
  const at = new Date(log.timestamp);
  if (Number.isNaN(at.getTime()) || !log.id) return null;
  return Buffer.from(JSON.stringify({ t: at.toISOString(), i: log.id })).toString("base64url");
}

function decodeAuditCursor(raw: string): { timestamp: Date; id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (
      typeof parsed?.t === "string" &&
      typeof parsed?.i === "string" &&
      parsed.i.length > 0 &&
      parsed.i.length <= 128
    ) {
      const timestamp = new Date(parsed.t);
      if (!Number.isNaN(timestamp.getTime()) && timestamp.toISOString() === parsed.t) {
        return { timestamp, id: parsed.i };
      }
    }
  } catch {
    // fall through: not a cursor we issued
  }
  return null;
}

/**
 * Success envelope that always carries the request's correlation and request identifiers, so an
 * operator can tie an audit response to logs and traces. Omitted outside a request context.
 */
function auditSuccess<T>(data: T) {
  const requestId = getRequestId();
  return {
    ...successResponse(data, getCorrelationId()),
    ...(requestId && { requestId }),
  };
}

// Validation schema
const auditFilterSchema = z.object({
  adminId: z.string().optional(),
  // `actor` is an alias for `adminId`; `actionType` matches the action exactly
  // (whereas `action` is a substring match).
  actor: z.string().min(1).optional(),
  action: z.string().optional(),
  actionType: z.string().min(1).optional(),
  resource: z.string().optional(),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
  limit: z.string().regex(/^\d+$/).optional(),
  offset: z.string().regex(/^\d+$/).optional(),
});

// Query schema: adds `actor` (alias for adminId), page-based pagination and
// bounds on page size / date range.
const auditQuerySchema = auditFilterSchema
  .extend({
    page: z.string().regex(/^[1-9]\d*$/).optional(),
    cursor: z
      .string()
      .min(1)
      .max(MAX_AUDIT_CURSOR_LENGTH)
      .refine((c) => decodeAuditCursor(c) !== null, { message: "cursor is invalid" })
      .optional(),
  })
  .refine((q) => !q.limit || Number(q.limit) >= 1, {
    message: "limit must be at least 1",
    path: ["limit"],
  })
  .refine((q) => !q.limit || Number(q.limit) <= MAX_AUDIT_PAGE_SIZE, {
    message: `limit must not exceed ${MAX_AUDIT_PAGE_SIZE}`,
    path: ["limit"],
  })
  .refine((q) => !(q.page && q.offset), {
    message: "Use either page or offset, not both",
    path: ["page"],
  })
  .refine((q) => !(q.cursor && (q.page || q.offset)), {
    message: "Use either cursor or page/offset, not both",
    path: ["cursor"],
  })
  .refine(
    (q) =>
      !q.startDate ||
      !q.endDate ||
      new Date(q.startDate).getTime() <= new Date(q.endDate).getTime(),
    { message: "startDate must be before endDate", path: ["startDate"] }
  );

const REPLAY_ACTION_PREFIX = "EVENT_REPLAY";
const MAX_REPLAY_ERROR_LENGTH = 200;

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const numberOrNull = (v: unknown) => (typeof v === "number" ? v : null);

/**
 * Summarise an event-replay audit entry (written by the event replay routes)
 * so the outcome is visible without parsing before/after state. Returns null
 * for every other action. Only counters and a truncated error message are
 * surfaced; replay payloads are never copied.
 */
function replayOutcome(log: any) {
  if (typeof log?.action !== "string" || !log.action.startsWith(REPLAY_ACTION_PREFIX)) {
    return null;
  }
  const before = asRecord(log.beforeState);
  const after = asRecord(log.afterState);
  const status =
    after.status === "completed" || after.status === "failed" ? after.status : "unknown";

  return {
    status,
    dryRun: typeof before.dryRun === "boolean" ? before.dryRun : null,
    startLedger: numberOrNull(before.startLedger),
    endLedger: numberOrNull(before.endLedger),
    eventsProcessed: numberOrNull(after.eventsProcessed),
    eventsSkipped: numberOrNull(after.eventsSkipped),
    errorCount: numberOrNull(after.errorCount),
    finalCursor: typeof after.finalCursor === "string" ? after.finalCursor : null,
    duration: numberOrNull(after.duration),
    error:
      typeof after.error === "string"
        ? after.error.slice(0, MAX_REPLAY_ERROR_LENGTH)
        : null,
  };
}

function withReplayOutcome(log: any) {
  const outcome = replayOutcome(log);
  return outcome ? { ...log, replayOutcome: outcome } : log;
}

// Deterministic JSON: object keys are sorted so the digest does not depend on
// property insertion order.
const sortKeys = (_key: string, value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(
        Object.keys(value as object)
          .sort()
          .map((k) => [k, (value as Record<string, unknown>)[k]])
      )
    : value;

/**
 * Integrity metadata for an export: SHA-256 over the canonical JSON of the
 * exported `logs` array (sorted keys, ISO-8601 dates), so a consumer can
 * recompute it from the received logs and detect truncation or tampering.
 */
function exportIntegrity(logs: Array<{ timestamp?: unknown }>) {
  const times = logs
    .map((l) => (l.timestamp != null ? new Date(l.timestamp as any).getTime() : NaN))
    .filter((t) => !Number.isNaN(t));
  return {
    algorithm: "sha256",
    canonicalization: "json-sorted-keys",
    digest: createHash("sha256").update(JSON.stringify(logs, sortKeys)).digest("hex"),
    recordCount: logs.length,
    oldestTimestamp: times.length ? new Date(Math.min(...times)).toISOString() : null,
    newestTimestamp: times.length ? new Date(Math.max(...times)).toISOString() : null,
  };
}

const MAX_RETENTION_PREVIEW_DAYS = 3650;

const MAX_RECONCILIATION_ERROR_LENGTH = 200;

const reconciliationSummarySchema = z
  .object({
    streamId: z.string().min(1).max(128).optional(),
    projection: z.string().min(1).max(128).optional(),
  })
  .strict();

/**
 * Structured reconciliation summary returned by the admin audit router.
 * Only counters, timestamps and truncated error messages are surfaced;
 * reconciliation payloads are never copied into the response.
 */
export interface ReconciliationSummary {
  status: "ok" | "degraded" | "failed";
  stream: {
    status: "ok" | "degraded" | "failed";
    checked: number;
    mismatched: number;
    repaired: number;
    durationMs: number;
    errors: string[];
  };
  projection: {
    status: "ok" | "degraded" | "failed";
    checked: number;
    inconsistent: number;
    durationMs: number;
    errors: string[];
  };
  startedAt: string;
  completedAt: string;
  durationMs: number;
  errors: string[];
}

function truncateError(message: unknown): string {
  const text = typeof message === "string" ? message : "unknown error";
  return text.slice(0, MAX_RECONCILIATION_ERROR_LENGTH);
}

function normalizeErrors(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((e) => typeof e === "string" && e.length > 0)
    .slice(0, 10)
    .map(truncateError);
}

function normalizeStatus(raw: unknown): "ok" | "degraded" | "failed" {
  return raw === "ok" || raw === "degraded" || raw === "failed" ? raw : "failed";
}

function countOrZero(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

function durationOrZero(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

const MAX_ROTATION_HISTORY_PAGE_SIZE = 100;
const DEFAULT_ROTATION_HISTORY_PAGE_SIZE = 25;
const ROTATION_ACTION_PREFIX = "API_KEY_ROTAT";
const ROTATION_RESOURCE = "api_key";
const MAX_ROTATION_REASON_LENGTH = 200;

const rotationHistoryQuerySchema = z
  .object({
    keyId: z.string().min(1).max(128).optional(),
    limit: z.string().regex(/^\d+$/).optional(),
    offset: z.string().regex(/^\d+$/).optional(),
  })
  .refine((q) => !q.limit || Number(q.limit) >= 1, {
    message: "limit must be at least 1",
    path: ["limit"],
  })
  .refine((q) => !q.limit || Number(q.limit) <= MAX_ROTATION_HISTORY_PAGE_SIZE, {
    message: `limit must not exceed ${MAX_ROTATION_HISTORY_PAGE_SIZE}`,
    path: ["limit"],
  });

/**
 * Weak validator derived from the serialized payload, scoped to the tenant so
 * a cached validator can never be replayed against another tenant's data.
 */
function scopedEtag(tenantId: string | undefined, payload: string): string {
  const digest = createHash("sha256")
    .update(tenantId ?? "global")
    .update("\u0000")
    .update(payload)
    .digest("hex")
    .slice(0, 32);
  return `W/"${digest}"`;
}

function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const candidates = header.split(",").map((v) => v.trim());
  if (candidates.includes("*")) return true;
  const strip = (v: string) => v.replace(/^W\//, "");
  const target = strip(etag);
  return candidates.some((c) => strip(c) === target);
}

/**
 * Project a rotation audit record into an operator-safe summary. Only the key
 * identifier, timestamp, actor, status and a truncated reason are surfaced;
 * key material, hashes and raw payloads are never copied.
 */
function rotationHistoryEntry(log: any) {
  const before = asRecord(log?.beforeState);
  const after = asRecord(log?.afterState);
  const keyId =
    (typeof after.keyId === "string" && after.keyId) ||
    (typeof before.keyId === "string" && before.keyId) ||
    (typeof log?.resourceId === "string" && log.resourceId) ||
    null;
  const status =
    log?.action === "API_KEY_ROTATION_COMMITTED"
      ? "committed"
      : typeof after.status === "string"
        ? after.status
        : "rotated";
  const reason =
    typeof after.reason === "string"
      ? after.reason.slice(0, MAX_ROTATION_REASON_LENGTH)
      : typeof before.reason === "string"
        ? before.reason.slice(0, MAX_ROTATION_REASON_LENGTH)
        : null;
  return {
    id: log?.id ?? null,
    keyId,
    action: log?.action ?? null,
    rotatedAt:
      log?.timestamp != null ? new Date(log.timestamp).toISOString() : null,
    actor: log?.adminId ?? null,
    status,
    reason,
  };
}

const retentionPreviewSchema = z
  .object({ retentionDays: z.string().regex(/^[1-9]\d*$/).optional() })
  .refine(
    (q) => !q.retentionDays || Number(q.retentionDays) <= MAX_RETENTION_PREVIEW_DAYS,
    {
      message: `retentionDays must not exceed ${MAX_RETENTION_PREVIEW_DAYS}`,
      path: ["retentionDays"],
    }
  );

// GET /api/admin/audit - Query audit logs with filters (actor, action,
// resource, date range) and database-side pagination. Admin role required.
router.get("/", authenticateAdmin, requireAuditAccess, async (req, res) => {
  try {
    const filters = auditQuerySchema.parse(req.query);

    // Parse numeric filters defensively: radix 10, discard NaN and negative
    // values, and fall back to defaults (DEFAULT_AUDIT_PAGE_SIZE for limit).
    const limit = parseLimit(
      filters.limit,
      DEFAULT_AUDIT_PAGE_SIZE,
      MAX_AUDIT_PAGE_SIZE
    );
    const page = parseNonNegativeInt(filters.page);
    const offset =
      page !== undefined && page > 0
        ? (page - 1) * limit
        : (parseNonNegativeInt(filters.offset) ?? 0);

    const cursor = filters.cursor ? decodeAuditCursor(filters.cursor) ?? undefined : undefined;

    const { logs: fetched, total } = await Database.queryAuditLogs({
      adminId: filters.actor ?? filters.adminId,
      action: filters.action,
      actionType: filters.actionType,
      resource: filters.resource,
      startDate: filters.startDate ? new Date(filters.startDate) : undefined,
      endDate: filters.endDate ? new Date(filters.endDate) : undefined,
      cursor,
      skip: cursor ? 0 : offset,
      // Cursor mode fetches one extra row to learn whether another page follows.
      take: cursor ? limit + 1 : limit,
    });

    if (cursor) {
      const hasMore = fetched.length > limit;
      const logs = fetched.slice(0, limit);
      return res.json(
        auditSuccess({
          logs: logs.map(withReplayOutcome),
          pagination: {
            total,
            limit,
            hasMore,
            nextCursor: hasMore ? encodeAuditCursor(logs[logs.length - 1]) ?? null : null,
          },
        })
      );
    }

    const hasMore = offset + limit < total;
    const nextCursor =
      hasMore && fetched.length > 0 ? encodeAuditCursor(fetched[fetched.length - 1]) : null;
    res.json(
      auditSuccess({
        logs: fetched.map(withReplayOutcome),
        pagination: {
          total,
          limit,
          offset,
          page: Math.floor(offset / limit) + 1,
          totalPages: Math.ceil(total / limit),
          hasMore,
          // Lets an offset-paging client switch to stable cursor paging from any page.
          ...(nextCursor ? { nextCursor } : {}),
        },
      })
    );
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json(
        errorResponse({
          code: "VALIDATION_ERROR",
          message: "Invalid filters",
          details: error.issues,
        })
      );
    }
    console.error("Error fetching audit logs:", error);
    res.status(500).json(
      errorResponse({
        code: "INTERNAL_SERVER_ERROR",
        message: "Failed to fetch audit logs",
      })
    );
  }
});

// GET /api/admin/audit/export - Read-only export of audit logs with integrity
// metadata (record count, time span and a SHA-256 digest of the exported logs).
router.get("/export", authenticateAdmin, requireAuditAccess, async (req, res) => {
  try {
    const filters = auditFilterSchema.parse(req.query);

    const auditFilters: any = {};
    const exportActor = filters.actor ?? filters.adminId;
    if (exportActor) auditFilters.adminId = exportActor;
    if (filters.action) auditFilters.action = filters.action;
    if (filters.actionType) auditFilters.actionType = filters.actionType;
    if (filters.resource) auditFilters.resource = filters.resource;
    if (filters.startDate) auditFilters.startDate = new Date(filters.startDate);
    if (filters.endDate) auditFilters.endDate = new Date(filters.endDate);

    // Bounded read: fetch at most one row past the cap so truncation can be
    // detected without loading the whole audit table.
    const { logs: fetched } = await Database.queryAuditLogs({
      adminId: auditFilters.adminId,
      action: auditFilters.action,
      resource: auditFilters.resource,
      startDate: auditFilters.startDate,
      endDate: auditFilters.endDate,
      skip: 0,
      take: MAX_AUDIT_EXPORT_ROWS + 1,
    });
    const truncated = fetched.length > MAX_AUDIT_EXPORT_ROWS;
    const logs = truncated ? fetched.slice(0, MAX_AUDIT_EXPORT_ROWS) : fetched;

    const integrity = exportIntegrity(logs);
    const exportData = {
      logs,
      exportedAt: new Date(),
      exportedBy: req.admin?.id,
      filters: auditFilters,
      truncated,
      maxRows: MAX_AUDIT_EXPORT_ROWS,
      integrity,
    };

    res.setHeader("Content-Type", "application/json");
    res.setHeader("X-Audit-Export-Digest", `sha256=${integrity.digest}`);
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="audit_logs_${Date.now()}.json"`
    );
    res.json(auditSuccess(exportData));
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json(
        errorResponse({
          code: "VALIDATION_ERROR",
          message: "Invalid filters",
          details: error.issues,
        })
      );
    }
    console.error("Error exporting audit logs:", error);
    res.status(500).json(
      errorResponse({
        code: "INTERNAL_SERVER_ERROR",
        message: "Failed to export audit logs",
      })
    );
  }
});

// GET /api/admin/audit/reconciliation-summary - Runs stream reconciliation and
// projection consistency checks for the caller's tenant and returns a
// structured summary. Read-only: no repairs are applied here.
router.get(
  "/reconciliation-summary",
  authenticateAdmin,
  requireAuditAccess,
  async (req, res) => {
    try {
      const params = reconciliationSummarySchema.parse(req.query);
      const tenantId = req.tenant?.id;

      const startedAt = new Date();
      const [streamResult, projectionResult] = await Promise.all([
        runStreamReconciliation({ tenantId, streamId: params.streamId }),
        checkProjectionConsistency({ tenantId, projection: params.projection }),
      ]);
      const completedAt = new Date();

      const streamErrors = normalizeErrors(streamResult?.errors);
      const projectionErrors = normalizeErrors(projectionResult?.errors);
      const errors = [...streamErrors, ...projectionErrors];

      const streamStatus = normalizeStatus(streamResult?.status);
      const projectionStatus = normalizeStatus(projectionResult?.status);
      const status: ReconciliationSummary["status"] =
        streamStatus === "failed" || projectionStatus === "failed"
          ? "failed"
          : streamStatus === "degraded" || projectionStatus === "degraded"
            ? "degraded"
            : "ok";

      const summary: ReconciliationSummary = {
        status,
        stream: {
          status: streamStatus,
          checked: countOrZero(streamResult?.checked),
          mismatched: countOrZero(streamResult?.mismatched),
          repaired: countOrZero(streamResult?.repaired),
          durationMs: durationOrZero(streamResult?.durationMs),
          errors: streamErrors,
        },
        projection: {
          status: projectionStatus,
          checked: countOrZero(projectionResult?.checked),
          inconsistent: countOrZero(projectionResult?.inconsistent),
          durationMs: durationOrZero(projectionResult?.durationMs),
          errors: projectionErrors,
        },
        startedAt: startedAt.toISOString(),
        completedAt: completedAt.toISOString(),
        durationMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
        errors,
      };

      res.json(auditSuccess(summary));
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json(
          errorResponse({
            code: "VALIDATION_ERROR",
            message: "Invalid reconciliation summary parameters",
            details: error.issues,
          })
        );
      }
      console.error("Error building reconciliation summary:", error);
      res.status(500).json(
        errorResponse({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to build reconciliation summary",
        })
      );
    }
  }
);

// GET /api/admin/audit/retention-preview - Dry run of the audit retention job:
// reports what would be archived and purged for `retentionDays` (defaults to
// the job's configured window) without archiving, purging or checkpointing.
router.get(
  "/retention-preview",
  authenticateAdmin,
  requireAuditAccess,
  async (req, res) => {
    try {
      const { retentionDays } = retentionPreviewSchema.parse(req.query);
      const preview = await previewAuditRetention(
        retentionDays ? Number(retentionDays) : undefined
      );
      res.json(successResponse(preview));
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json(
          errorResponse({
            code: "VALIDATION_ERROR",
            message: "Invalid retention preview parameters",
            details: error.issues,
          })
        );
      }
      console.error("Error previewing audit retention:", error);
      res.status(500).json(
        errorResponse({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to preview audit retention",
        })
      );
    }
  }
);

// GET /api/admin/audit/token-statistics - Expensive aggregate token statistics
// with conditional-request support (ETag / If-None-Match). Validators are
// scoped per tenant so a cached response cannot leak across tenants.
router.get(
  "/token-statistics",
  authenticateAdmin,
  requireAuditAccess,
  async (req, res) => {
    try {
      const tenantId = getTenantId();
      const stats = await Database.getTokenStatistics({ tenantId });
      const payload = JSON.stringify(auditSuccess(stats));
      const etag = scopedEtag(tenantId, payload);

      res.setHeader("ETag", etag);
      res.setHeader("Cache-Control", "private, no-cache");

      if (ifNoneMatchMatches(req.headers["if-none-match"], etag)) {
        return res.status(304).end();
      }

      res.setHeader("Content-Type", "application/json");
      res.send(payload);
    } catch (error) {
      console.error("Error fetching token statistics:", error);
      res.status(500).json(
        errorResponse({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to fetch token statistics",
        })
      );
    }
  }
);

// GET /api/admin/audit/api-key-rotations - Paginated API-key rotation history
// for authorized operators, sourced from rotation audit records. Never returns
// key secrets or hashes.
router.get(
  "/api-key-rotations",
  authenticateAdmin,
  requireAuditAccess,
  async (req, res) => {
    try {
      const query = rotationHistoryQuerySchema.parse(req.query);
      const limit = parseLimit(
        query.limit,
        DEFAULT_ROTATION_HISTORY_PAGE_SIZE,
        MAX_ROTATION_HISTORY_PAGE_SIZE
      );
      const offset = parseNonNegativeInt(query.offset) ?? 0;
      const tenantId = getTenantId();

      const { logs, total } = await Database.queryAuditLogs({
        tenantId,
        resource: ROTATION_RESOURCE,
        action: ROTATION_ACTION_PREFIX,
        resourceId: query.keyId,
        skip: offset,
        take: limit,
      });

      if (query.keyId && total === 0) {
        return res.status(404).json(
          errorResponse({
            code: "NOT_FOUND",
            message: "No rotation history found for the requested key",
          })
        );
      }

      res.json(
        auditSuccess({
          rotations: logs.map(rotationHistoryEntry),
          pagination: {
            total,
            limit,
            offset,
            hasMore: offset + limit < total,
          },
        })
      );
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json(
          errorResponse({
            code: "VALIDATION_ERROR",
            message: "Invalid rotation history parameters",
            details: error.issues,
          })
        );
      }
      console.error("Error fetching API-key rotation history:", error);
      res.status(500).json(
        errorResponse({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to fetch API-key rotation history",
        })
      );
    }
  }
);

export default router;
