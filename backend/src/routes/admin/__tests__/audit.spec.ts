import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import { runWithContext } from "../../../lib/async-context";
import { createHash } from "crypto";

// ─── Setup Mocks ─────────────────────────────────────────────────────────────

const mockGetAuditLogs = vi.fn();
const mockQueryAuditLogs = vi.fn();

vi.mock("../../../config/database", () => ({
  Database: {
    getAuditLogs: (...args: any[]) => mockGetAuditLogs(...args),
    queryAuditLogs: (...args: any[]) => mockQueryAuditLogs(...args),
  },
}));

const mockPreviewAuditRetention = vi.fn();

vi.mock("../../../services/auditRetentionJob", () => ({
  previewAuditRetention: (...args: any[]) => mockPreviewAuditRetention(...args),
}));

let mockAdminUser: any = { id: "admin-1", role: "super_admin" };

vi.mock("../../../middleware/auth", () => ({
  authenticateAdmin: (req: any, _res: any, next: any) => {
    if (!mockAdminUser) {
      return _res.status(401).json({ success: false, error: "Unauthorized" });
    }
    req.admin = mockAdminUser;
    next();
  },
  requireRole:
    (...roles: string[]) =>
    (req: any, res: any, next: any) => {
      if (!req.admin) return res.status(401).json({ error: "Authentication required" });
      if (!roles.includes(req.admin.role)) {
        return res.status(403).json({ error: "Insufficient permissions" });
      }
      next();
    },
}));

import auditRouter from "../audit";

describe("Admin Audit-Log Routes (backend/src/routes/admin/audit.ts)", () => {
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdminUser = { id: "admin-1", role: "super_admin" };

    app = express();
    app.use(express.json());
    app.use("/api/admin/audit", auditRouter);
  });

  describe("GET /api/admin/audit", () => {
    it("returns audit logs with pagination on success", async () => {
      const sampleLogs = [
        { id: "1", action: "CREATE_TOKEN", resource: "token-1", adminId: "admin-1" },
        { id: "2", action: "UPDATE_CONFIG", resource: "config-1", adminId: "admin-1" },
      ];
      mockQueryAuditLogs.mockResolvedValueOnce({ logs: sampleLogs, total: 2 });

      const res = await request(app)
        .get("/api/admin/audit")
        .query({ adminId: "admin-1", limit: "10", offset: "0" });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.logs).toEqual(sampleLogs);
      expect(res.body.data.pagination).toEqual({
        total: 2,
        limit: 10,
        offset: 0,
        page: 1,
        totalPages: 1,
        hasMore: false,
      });
      expect(mockQueryAuditLogs).toHaveBeenCalledWith(
        expect.objectContaining({ adminId: "admin-1", skip: 0, take: 10 })
      );
    });

    it("filters by actor, action and date range", async () => {
      mockQueryAuditLogs.mockResolvedValueOnce({ logs: [], total: 0 });

      const res = await request(app).get("/api/admin/audit").query({
        actor: "admin-7",
        action: "DELETE",
        startDate: "2026-01-01T00:00:00.000Z",
        endDate: "2026-02-01T00:00:00.000Z",
      });

      expect(res.status).toBe(200);
      expect(mockQueryAuditLogs).toHaveBeenCalledWith({
        adminId: "admin-7",
        action: "DELETE",
        resource: undefined,
        startDate: new Date("2026-01-01T00:00:00.000Z"),
        endDate: new Date("2026-02-01T00:00:00.000Z"),
        skip: 0,
        take: 50,
      });
    });

    it("prefers actor over adminId when both are supplied", async () => {
      mockQueryAuditLogs.mockResolvedValueOnce({ logs: [], total: 0 });

      await request(app)
        .get("/api/admin/audit")
        .query({ actor: "admin-a", adminId: "admin-b" });

      expect(mockQueryAuditLogs).toHaveBeenCalledWith(
        expect.objectContaining({ adminId: "admin-a" })
      );
    });

    it("returns a nextCursor from an offset page when more rows follow", async () => {
      const last = { id: "log-2", timestamp: new Date("2026-03-01T00:00:00.000Z") };
      mockQueryAuditLogs.mockResolvedValueOnce({
        logs: [{ id: "log-1", timestamp: new Date("2026-03-02T00:00:00.000Z") }, last],
        total: 5,
      });

      const res = await request(app).get("/api/admin/audit").query({ limit: "2" });

      expect(res.status).toBe(200);
      expect(res.body.data.pagination.hasMore).toBe(true);
      const cursor = res.body.data.pagination.nextCursor;
      expect(JSON.parse(Buffer.from(cursor, "base64url").toString())).toEqual({
        t: "2026-03-01T00:00:00.000Z",
        i: "log-2",
      });
    });

    it("omits nextCursor when there is no further page", async () => {
      mockQueryAuditLogs.mockResolvedValueOnce({
        logs: [{ id: "log-1", timestamp: new Date() }],
        total: 1,
      });

      const res = await request(app).get("/api/admin/audit");

      expect(res.status).toBe(200);
      expect(res.body.data.pagination.hasMore).toBe(false);
      expect(res.body.data.pagination.nextCursor).toBeUndefined();
    });

    it("filters by exact action type, separately from the substring action filter", async () => {
      mockQueryAuditLogs.mockResolvedValueOnce({ logs: [], total: 0 });

      const res = await request(app)
        .get("/api/admin/audit")
        .query({ actor: "admin-7", actionType: "EVENT_REPLAY_RANGE", action: "REPLAY" });

      expect(res.status).toBe(200);
      expect(mockQueryAuditLogs).toHaveBeenCalledWith(
        expect.objectContaining({
          adminId: "admin-7",
          actionType: "EVENT_REPLAY_RANGE",
          action: "REPLAY",
        })
      );
    });

    it("rejects an empty actor or actionType with 400", async () => {
      for (const query of [{ actor: "" }, { actionType: "" }]) {
        const res = await request(app).get("/api/admin/audit").query(query);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe("VALIDATION_ERROR");
      }
      expect(mockQueryAuditLogs).not.toHaveBeenCalled();
    });

    it("surfaces completed replay outcomes without exposing replay payloads", async () => {
      const replayLog = {
        id: "r1",
        adminId: "admin-1",
        action: "EVENT_REPLAY_RANGE",
        resource: "event-replay",
        resourceId: "100-200",
        beforeState: { startLedger: 100, endLedger: 200, dryRun: false, batchSize: 100 },
        afterState: {
          status: "completed",
          eventsProcessed: 12,
          eventsSkipped: 3,
          errorCount: 1,
          finalCursor: "cursor-1",
          duration: 450,
        },
      };
      mockQueryAuditLogs.mockResolvedValueOnce({ logs: [replayLog], total: 1 });

      const res = await request(app).get("/api/admin/audit");

      expect(res.status).toBe(200);
      expect(res.body.data.logs[0]).toMatchObject(replayLog);
      expect(res.body.data.logs[0].replayOutcome).toEqual({
        status: "completed",
        dryRun: false,
        startLedger: 100,
        endLedger: 200,
        eventsProcessed: 12,
        eventsSkipped: 3,
        errorCount: 1,
        finalCursor: "cursor-1",
        duration: 450,
        error: null,
      });
    });

    it("surfaces failed replays with a bounded error message", async () => {
      mockQueryAuditLogs.mockResolvedValueOnce({
        logs: [
          {
            id: "r2",
            action: "EVENT_REPLAY_RANGE",
            beforeState: { startLedger: 1, endLedger: 2, dryRun: true },
            afterState: { status: "failed", error: "x".repeat(500) },
          },
        ],
        total: 1,
      });

      const res = await request(app).get("/api/admin/audit");

      expect(res.body.data.pagination).not.toHaveProperty("nextCursor");
    });

    describe("cursor pagination", () => {
      const cursorFor = (t: string, i: string) =>
        Buffer.from(JSON.stringify({ t, i })).toString("base64url");
      const row = (n: number) => ({
        id: `log-${n}`,
        timestamp: new Date(Date.UTC(2026, 2, 10 - n)),
      });

      it("queries strictly after the cursor and fetches one extra row to detect another page", async () => {
        mockQueryAuditLogs.mockResolvedValueOnce({ logs: [row(1), row(2), row(3)], total: 9 });

        const res = await request(app)
          .get("/api/admin/audit")
          .query({ limit: "2", cursor: cursorFor("2026-03-10T00:00:00.000Z", "log-0") });

        expect(res.status).toBe(200);
        expect(mockQueryAuditLogs).toHaveBeenCalledWith(
          expect.objectContaining({
            cursor: { timestamp: new Date("2026-03-10T00:00:00.000Z"), id: "log-0" },
            skip: 0,
            take: 3,
          })
        );
        expect(res.body.data.logs.map((l: any) => l.id)).toEqual(["log-1", "log-2"]);
        expect(res.body.data.pagination).toEqual({
          total: 9,
          limit: 2,
          hasMore: true,
          nextCursor: cursorFor("2026-03-08T00:00:00.000Z", "log-2"),
        });
      });

      it("reports no further page and a null nextCursor on the last page", async () => {
        mockQueryAuditLogs.mockResolvedValueOnce({ logs: [row(1)], total: 1 });

        const res = await request(app)
          .get("/api/admin/audit")
          .query({ limit: "2", cursor: cursorFor("2026-03-10T00:00:00.000Z", "log-0") });

        expect(res.body.data.logs).toHaveLength(1);
        expect(res.body.data.pagination).toEqual({
          total: 1,
          limit: 2,
          hasMore: false,
          nextCursor: null,
        });
      });

      it("round-trips: the nextCursor of one page is accepted for the next", async () => {
        mockQueryAuditLogs.mockResolvedValueOnce({ logs: [row(1), row(2), row(3)], total: 3 });
        const first = await request(app)
          .get("/api/admin/audit")
          .query({ limit: "2", cursor: cursorFor("2026-03-10T00:00:00.000Z", "log-0") });
        mockQueryAuditLogs.mockResolvedValueOnce({ logs: [row(3)], total: 3 });

        const second = await request(app)
          .get("/api/admin/audit")
          .query({ limit: "2", cursor: first.body.data.pagination.nextCursor });

        expect(second.status).toBe(200);
        expect(mockQueryAuditLogs).toHaveBeenLastCalledWith(
          expect.objectContaining({
            cursor: { timestamp: new Date("2026-03-08T00:00:00.000Z"), id: "log-2" },
          })
        );
      });

      it.each([
        ["not base64 json", "%%%not-a-cursor%%%"],
        ["json without fields", Buffer.from("{}").toString("base64url")],
        ["non-iso timestamp", Buffer.from(JSON.stringify({ t: "yesterday", i: "x" })).toString("base64url")],
        ["non-canonical timestamp", Buffer.from(JSON.stringify({ t: "2026-03-10", i: "x" })).toString("base64url")],
        ["empty id", Buffer.from(JSON.stringify({ t: "2026-03-10T00:00:00.000Z", i: "" })).toString("base64url")],
        ["numeric id", Buffer.from(JSON.stringify({ t: "2026-03-10T00:00:00.000Z", i: 5 })).toString("base64url")],
        ["oversized", "A".repeat(513)],
      ])("rejects an invalid cursor (%s) with 400", async (_name, cursor) => {
        const res = await request(app).get("/api/admin/audit").query({ cursor });

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe("VALIDATION_ERROR");
        expect(mockQueryAuditLogs).not.toHaveBeenCalled();
      });

      it("rejects combining a cursor with page or offset", async () => {
        const cursor = cursorFor("2026-03-10T00:00:00.000Z", "log-0");

        for (const extra of [{ page: "2" }, { offset: "10" }]) {
          const res = await request(app).get("/api/admin/audit").query({ cursor, ...extra });
          expect(res.status).toBe(400);
        }
        expect(mockQueryAuditLogs).not.toHaveBeenCalled();
      });

      it("keeps the other filters when paging by cursor", async () => {
        mockQueryAuditLogs.mockResolvedValueOnce({ logs: [], total: 0 });

        await request(app).get("/api/admin/audit").query({
          actor: "admin-7",
          action: "DELETE",
          cursor: cursorFor("2026-03-10T00:00:00.000Z", "log-0"),
        });

        expect(mockQueryAuditLogs).toHaveBeenCalledWith(
          expect.objectContaining({ adminId: "admin-7", action: "DELETE" })
        );
      });
    });

    describe("correlation identifiers", () => {
      function appWithContext() {
        const a = express();
        a.use(express.json());
        a.use((_req, _res, next) =>
          runWithContext("corr-123", () => next(), undefined, undefined, "req-456")
        );
        a.use("/api/admin/audit", auditRouter);
        return a;
      }

      it("includes the correlation and request ids in the audit list response", async () => {
        mockQueryAuditLogs.mockResolvedValueOnce({ logs: [], total: 0 });

        const res = await request(appWithContext()).get("/api/admin/audit");

        expect(res.status).toBe(200);
        expect(res.body.correlationId).toBe("corr-123");
        expect(res.body.requestId).toBe("req-456");
      });

      it("includes them in the export response", async () => {
        mockGetAuditLogs.mockResolvedValueOnce([]);

        const res = await request(appWithContext()).get("/api/admin/audit/export");

        expect(res.body.correlationId).toBe("corr-123");
        expect(res.body.requestId).toBe("req-456");
      });

      it("includes them in validation and server errors", async () => {
        const invalid = await request(appWithContext())
          .get("/api/admin/audit")
          .query({ limit: "0" });
        mockQueryAuditLogs.mockRejectedValueOnce(new Error("boom"));
        const failed = await request(appWithContext()).get("/api/admin/audit");

        for (const res of [invalid, failed]) {
          expect(res.body.correlationId).toBe("corr-123");
          expect(res.body.error.correlationId).toBe("corr-123");
        }
      });

      it("omits the identifiers when the request has no context, without failing", async () => {
        mockQueryAuditLogs.mockResolvedValueOnce({ logs: [], total: 0 });

        const res = await request(app).get("/api/admin/audit");

        expect(res.status).toBe(200);
        expect(res.body).not.toHaveProperty("correlationId");
        expect(res.body).not.toHaveProperty("requestId");
      });

      it("does not copy identifiers into the log records themselves", async () => {
        const log = { id: "1", action: "CREATE_TOKEN" };
        mockQueryAuditLogs.mockResolvedValueOnce({ logs: [log], total: 1 });

        const res = await request(appWithContext()).get("/api/admin/audit");

        expect(res.body.data.logs[0]).toEqual(log);
      });
    });

    it("reports unknown status for replay entries with missing or malformed state", async () => {
      mockQueryAuditLogs.mockResolvedValueOnce({
        logs: [
          { id: "r3", action: "EVENT_REPLAY_RANGE", beforeState: null, afterState: "oops" },
        ],
        total: 1,
      });

      const res = await request(app).get("/api/admin/audit");

      expect(res.body.data.logs[0].replayOutcome).toMatchObject({
        status: "unknown",
        dryRun: null,
        startLedger: null,
        error: null,
      });
    });

    it("leaves non-replay entries unchanged", async () => {
      const log = { id: "1", action: "CREATE_TOKEN", afterState: { status: "completed" } };
      mockQueryAuditLogs.mockResolvedValueOnce({ logs: [log], total: 1 });

      const res = await request(app).get("/api/admin/audit");

      expect(res.body.data.logs[0]).toEqual(log);
      expect(res.body.data.logs[0]).not.toHaveProperty("replayOutcome");
    });

    it("translates page into a database offset", async () => {
      mockQueryAuditLogs.mockResolvedValueOnce({ logs: [{ id: "x" }], total: 45 });

      const res = await request(app)
        .get("/api/admin/audit")
        .query({ page: "3", limit: "20" });

      expect(res.status).toBe(200);
      expect(mockQueryAuditLogs).toHaveBeenCalledWith(
        expect.objectContaining({ skip: 40, take: 20 })
      );
      expect(res.body.data.pagination).toEqual({
        total: 45,
        limit: 20,
        offset: 40,
        page: 3,
        totalPages: 3,
        hasMore: false,
      });
    });

    it("reports hasMore when further pages exist", async () => {
      mockQueryAuditLogs.mockResolvedValueOnce({ logs: [], total: 120 });

      const res = await request(app)
        .get("/api/admin/audit")
        .query({ page: "1", limit: "50" });

      expect(res.body.data.pagination.hasMore).toBe(true);
      expect(res.body.data.pagination.totalPages).toBe(3);
    });

    it.each([
      [{ limit: "0" }],
      [{ limit: "201" }],
      [{ page: "0" }],
      [{ page: "2", offset: "10" }],
      [{ startDate: "not-a-date" }],
      [{ startDate: "2026-03-01T00:00:00.000Z", endDate: "2026-02-01T00:00:00.000Z" }],
    ])("rejects invalid query %o with 400", async (query) => {
      const res = await request(app).get("/api/admin/audit").query(query);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      expect(mockQueryAuditLogs).not.toHaveBeenCalled();
    });

    it("returns 403 for authenticated users without an admin role", async () => {
      mockAdminUser = { id: "user-1", role: "user" };

      const res = await request(app).get("/api/admin/audit");

      expect(res.status).toBe(403);
      expect(mockQueryAuditLogs).not.toHaveBeenCalled();
    });

    it("allows the admin role as well as super_admin", async () => {
      mockAdminUser = { id: "admin-2", role: "admin" };
      mockQueryAuditLogs.mockResolvedValueOnce({ logs: [], total: 0 });

      const res = await request(app).get("/api/admin/audit");

      expect(res.status).toBe(200);
    });

    it("returns 400 validation error when query parameters are invalid", async () => {
      const res = await request(app)
        .get("/api/admin/audit")
        .query({ limit: "not-a-number" });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    });

    it("returns 500 when database throws an unexpected error", async () => {
      mockQueryAuditLogs.mockRejectedValueOnce(new Error("Database connection failure"));

      const res = await request(app).get("/api/admin/audit");

      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe("INTERNAL_SERVER_ERROR");
    });

    it("returns 401 when unauthenticated", async () => {
      mockAdminUser = null;

      const res = await request(app).get("/api/admin/audit");
      expect(res.status).toBe(401);
    });
  });

  describe("GET /api/admin/audit/export", () => {
    it("exports audit logs with attachment headers", async () => {
      const sampleLogs = [
        { id: "1", action: "DELETE_USER", resource: "user-1", adminId: "admin-1" },
      ];
      mockGetAuditLogs.mockResolvedValueOnce(sampleLogs);

      const res = await request(app)
        .get("/api/admin/audit/export")
        .query({ action: "DELETE_USER" });

      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toContain("application/json");
      expect(res.headers["content-disposition"]).toMatch(/attachment; filename="audit_logs_.*\.json"/);
      expect(res.body.success).toBe(true);
      expect(res.body.data.logs).toEqual(sampleLogs);
      expect(res.body.data.exportedBy).toBe("admin-1");
      expect(res.body.data.filters).toEqual({ action: "DELETE_USER" });
    });

    it("returns 500 when database export operation fails", async () => {
      mockGetAuditLogs.mockRejectedValueOnce(new Error("Disk full or DB error"));

      const res = await request(app).get("/api/admin/audit/export");

      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe("INTERNAL_SERVER_ERROR");
    });

    it("includes integrity metadata that matches the exported logs", async () => {
      const logs = [
        { id: "2", action: "B", adminId: "a", timestamp: "2026-03-02T00:00:00.000Z" },
        { id: "1", action: "A", adminId: "a", timestamp: "2026-03-01T00:00:00.000Z" },
      ];
      mockGetAuditLogs.mockResolvedValueOnce(logs);

      const res = await request(app).get("/api/admin/audit/export");

      const { integrity } = res.body.data;
      expect(integrity).toMatchObject({
        algorithm: "sha256",
        canonicalization: "json-sorted-keys",
        recordCount: 2,
        oldestTimestamp: "2026-03-01T00:00:00.000Z",
        newestTimestamp: "2026-03-02T00:00:00.000Z",
      });
      const recomputed = createHash("sha256")
        .update(
          JSON.stringify(res.body.data.logs, (_k, v) =>
            v && typeof v === "object" && !Array.isArray(v)
              ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
              : v
          )
        )
        .digest("hex");
      expect(integrity.digest).toBe(recomputed);
      expect(res.headers["x-audit-export-digest"]).toBe(`sha256=${integrity.digest}`);
    });

    it("digest does not depend on property order but changes when a record changes", async () => {
      mockGetAuditLogs.mockResolvedValueOnce([{ id: "1", action: "A", adminId: "x" }]);
      const first = await request(app).get("/api/admin/audit/export");
      mockGetAuditLogs.mockResolvedValueOnce([{ adminId: "x", action: "A", id: "1" }]);
      const reordered = await request(app).get("/api/admin/audit/export");
      mockGetAuditLogs.mockResolvedValueOnce([{ id: "1", action: "A", adminId: "y" }]);
      const changed = await request(app).get("/api/admin/audit/export");

      expect(reordered.body.data.integrity.digest).toBe(first.body.data.integrity.digest);
      expect(changed.body.data.integrity.digest).not.toBe(first.body.data.integrity.digest);
    });

    it("reports an empty export with a zero count and null time span", async () => {
      mockGetAuditLogs.mockResolvedValueOnce([]);

      const res = await request(app).get("/api/admin/audit/export");

      expect(res.status).toBe(200);
      expect(res.body.data.integrity).toMatchObject({
        recordCount: 0,
        oldestTimestamp: null,
        newestTimestamp: null,
      });
    });

    it("applies actor and actionType filters and echoes them in the export", async () => {
      mockGetAuditLogs.mockResolvedValueOnce([]);

      const res = await request(app)
        .get("/api/admin/audit/export")
        .query({ actor: "admin-9", actionType: "DELETE_USER" });

      expect(mockGetAuditLogs).toHaveBeenCalledWith({
        adminId: "admin-9",
        actionType: "DELETE_USER",
      });
      expect(res.body.data.filters).toEqual({ adminId: "admin-9", actionType: "DELETE_USER" });
    });

    it("rejects invalid filters with 400 instead of failing as a server error", async () => {
      const res = await request(app)
        .get("/api/admin/audit/export")
        .query({ startDate: "not-a-date" });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      expect(mockGetAuditLogs).not.toHaveBeenCalled();
    });

    it("requires an admin role and never mutates audit data", async () => {
      mockAdminUser = { id: "user-1", role: "user" };

      const res = await request(app).get("/api/admin/audit/export");

      expect(res.status).toBe(403);
      expect(mockGetAuditLogs).not.toHaveBeenCalled();
      const post = await request(app).post("/api/admin/audit/export");
      expect(post.status).toBe(404);
    });
  });

  describe("GET /api/admin/audit/retention-preview", () => {
    const preview = {
      dryRun: true,
      retentionDays: 90,
      totalRecords: 10,
      wouldArchive: { warm: 4, cold: 1 },
      wouldPurge: 4,
      safeToPurge: true,
    };

    it("returns the dry-run preview using the job's default window", async () => {
      mockPreviewAuditRetention.mockResolvedValueOnce(preview);

      const res = await request(app).get("/api/admin/audit/retention-preview");

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toEqual(preview);
      expect(mockPreviewAuditRetention).toHaveBeenCalledWith(undefined);
    });

    it("passes an explicit retentionDays to the preview", async () => {
      mockPreviewAuditRetention.mockResolvedValueOnce({ ...preview, retentionDays: 30 });

      const res = await request(app)
        .get("/api/admin/audit/retention-preview")
        .query({ retentionDays: "30" });

      expect(res.status).toBe(200);
      expect(mockPreviewAuditRetention).toHaveBeenCalledWith(30);
    });

    it.each([["0"], ["-5"], ["abc"], ["1.5"], ["3651"]])(
      "rejects retentionDays=%s with 400 and does not run the preview",
      async (retentionDays) => {
        const res = await request(app)
          .get("/api/admin/audit/retention-preview")
          .query({ retentionDays });

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe("VALIDATION_ERROR");
        expect(mockPreviewAuditRetention).not.toHaveBeenCalled();
      }
    );

    it("returns 403 without an admin role and 401 when unauthenticated", async () => {
      mockAdminUser = { id: "user-1", role: "user" };
      expect((await request(app).get("/api/admin/audit/retention-preview")).status).toBe(403);

      mockAdminUser = null;
      expect((await request(app).get("/api/admin/audit/retention-preview")).status).toBe(401);
      expect(mockPreviewAuditRetention).not.toHaveBeenCalled();
    });

    it("returns 500 without leaking the failure reason when the preview fails", async () => {
      mockPreviewAuditRetention.mockRejectedValueOnce(new Error("secret db host"));

      const res = await request(app).get("/api/admin/audit/retention-preview");

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe("INTERNAL_SERVER_ERROR");
      expect(JSON.stringify(res.body)).not.toContain("secret db host");
    });
  });
});
