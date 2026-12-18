import { Router } from "express";
import { z } from "zod";
import { Database } from "../../config/database";
import { authenticateAdmin, requireRole } from "../../middleware/auth";
import { successResponse, errorResponse } from "../../utils/response";
import { parseLimit, parseNonNegativeInt } from "../../utils/pagination";
import { getCorrelationId, getRequestId } from "../../lib/async-context";

const router = Router();

export const DEFAULT_AUDIT_PAGE_SIZE = 50;
export const MAX_AUDIT_PAGE_SIZE = 200;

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
  action: z.string().optional(),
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
    actor: z.string().min(1).optional(),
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
          logs,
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
        logs: fetched,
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

// GET /api/admin/audit/export - Export audit logs
router.get("/export", authenticateAdmin, requireAuditAccess, async (req, res) => {
  try {
    const filters = auditFilterSchema.parse(req.query);

    const auditFilters: any = {};
    if (filters.adminId) auditFilters.adminId = filters.adminId;
    if (filters.action) auditFilters.action = filters.action;
    if (filters.resource) auditFilters.resource = filters.resource;
    if (filters.startDate) auditFilters.startDate = new Date(filters.startDate);
    if (filters.endDate) auditFilters.endDate = new Date(filters.endDate);

    const logs = await Database.getAuditLogs(auditFilters);

    const exportData = {
      logs,
      exportedAt: new Date(),
      exportedBy: req.admin?.id,
      filters: auditFilters,
    };

    res.setHeader("Content-Type", "application/json");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="audit_logs_${Date.now()}.json"`
    );
    res.json(auditSuccess(exportData));
  } catch (error) {
    console.error("Error exporting audit logs:", error);
    res.status(500).json(
      errorResponse({
        code: "INTERNAL_SERVER_ERROR",
        message: "Failed to export audit logs",
      })
    );
  }
});

export default router;
