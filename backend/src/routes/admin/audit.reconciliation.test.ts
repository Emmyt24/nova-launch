import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockQuery = vi.fn();

vi.mock('../db', () => ({
  query: (...args: unknown[]) => mockQuery(...args),
}));

const mockRequireAuth = vi.fn();
const mockRequireAdmin = vi.fn();

vi.mock('../middleware/auth', () => ({
  requireAuth: (req: any, res: any, next: any) => mockRequireAuth(req, res, next),
  requireAdmin: (req: any, res: any, next: any) => mockRequireAdmin(req, res, next),
}));

const mockReconciliationService = {
  runReconciliation: vi.fn(),
  getReconciliationSummary: vi.fn(),
};

vi.mock('../services/reconciliation', () => ({
  reconciliationService: mockReconciliationService,
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';

function buildApp() {
  const app = express();
  app.use(express.json());

  // Simulate the admin audit router mounting point.
  // The router is imported lazily so mocks are applied first.
  return import('./audit').then((mod) => {
    app.use('/api/admin/audit', mod.default);
    return app;
  });
}

function authAs(tenantId: string, role: 'admin' | 'user' = 'admin') {
  mockRequireAuth.mockImplementation((req: any, _res: any, next: any) => {
    req.user = { id: `user-${tenantId}`, tenantId, role };
    next();
  });
  mockRequireAdmin.mockImplementation((req: any, res: any, next: any) => {
    if (req.user?.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    next();
  });
}

function unauthenticated() {
  mockRequireAuth.mockImplementation((_req: any, res: any) => {
    res.status(401).json({ error: 'Unauthorized' });
  });
  mockRequireAdmin.mockImplementation((_req: any, _res: any, next: any) => next());
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('admin audit reconciliation summary routes', () => {
  let app: express.Express;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockQuery.mockReset();
    mockReconciliationService.runReconciliation.mockReset();
    mockReconciliationService.getReconciliationSummary.mockReset();
    app = await buildApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // Successful reconciliation returns structured summary
  // -------------------------------------------------------------------------

  describe('POST /api/admin/audit/reconciliation', () => {
    it('returns a structured summary with status, counts, and timestamps on success', async () => {
      authAs(TENANT_A);

      const startedAt = '2024-01-15T10:00:00.000Z';
      const completedAt = '2024-01-15T10:00:05.000Z';

      mockReconciliationService.runReconciliation.mockResolvedValue({
        status: 'ok',
        tenantId: TENANT_A,
        startedAt,
        completedAt,
        counts: {
          checked: 42,
          matched: 40,
          mismatched: 1,
          repaired: 1,
          skipped: 0,
        },
        errors: [],
      });

      const res = await request(app)
        .post('/api/admin/audit/reconciliation')
        .set('Idempotency-Key', 'idem-001')
        .send({ tenantId: TENANT_A });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: 'ok',
        tenantId: TENANT_A,
        startedAt,
        completedAt,
        counts: {
          checked: 42,
          matched: 40,
          mismatched: 1,
          repaired: 1,
          skipped: 0,
        },
        errors: [],
      });
    });

    it('returns zero counts with status "ok" for an empty/no-op reconciliation', async () => {
      authAs(TENANT_A);

      const startedAt = '2024-01-15T11:00:00.000Z';
      const completedAt = '2024-01-15T11:00:00.100Z';

      mockReconciliationService.runReconciliation.mockResolvedValue({
        status: 'ok',
        tenantId: TENANT_A,
        startedAt,
        completedAt,
        counts: {
          checked: 0,
          matched: 0,
          mismatched: 0,
          repaired: 0,
          skipped: 0,
        },
        errors: [],
      });

      const res = await request(app)
        .post('/api/admin/audit/reconciliation')
        .send({ tenantId: TENANT_A });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.counts).toEqual({
        checked: 0,
        matched: 0,
        mismatched: 0,
        repaired: 0,
        skipped: 0,
      });
      expect(res.body.errors).toEqual([]);
      expect(res.body.startedAt).toBe(startedAt);
      expect(res.body.completedAt).toBe(completedAt);
    });

    it('propagates failure details explicitly instead of returning a silent success', async () => {
      authAs(TENANT_A);

      mockReconciliationService.runReconciliation.mockRejectedValue(
        new Error('reconciliation store unavailable'),
      );

      const res = await request(app)
        .post('/api/admin/audit/reconciliation')
        .send({ tenantId: TENANT_A });

      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(res.body).toMatchObject({
        error: expect.stringContaining('reconciliation'),
      });
      expect(res.body.status).not.toBe('ok');
    });

    it('returns a structured failure summary when reconciliation reports errors', async () => {
      authAs(TENANT_A);

      const startedAt = '2024-01-15T12:00:00.000Z';
      const completedAt = '2024-01-15T12:00:02.000Z';

      mockReconciliationService.runReconciliation.mockResolvedValue({
        status: 'error',
        tenantId: TENANT_A,
        startedAt,
        completedAt,
        counts: {
          checked: 10,
          matched: 8,
          mismatched: 2,
          repaired: 0,
          skipped: 0,
        },
        errors: [
          { code: 'REPAIR_FAILED', message: 'could not repair record 123' },
        ],
      });

      const res = await request(app)
        .post('/api/admin/audit/reconciliation')
        .send({ tenantId: TENANT_A });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('error');
      expect(res.body.errors).toHaveLength(1);
      expect(res.body.errors[0]).toMatchObject({
        code: 'REPAIR_FAILED',
        message: expect.stringContaining('could not repair'),
      });
    });
  });

  // -------------------------------------------------------------------------
  // GET summary endpoint
  // -------------------------------------------------------------------------

  describe('GET /api/admin/audit/reconciliation/summary', () => {
    it('returns the latest structured summary for the caller tenant', async () => {
      authAs(TENANT_A);

      const summary = {
        status: 'ok',
        tenantId: TENANT_A,
        startedAt: '2024-01-15T10:00:00.000Z',
        completedAt: '2024-01-15T10:00:05.000Z',
        counts: {
          checked: 5,
          matched: 5,
          mismatched: 0,
          repaired: 0,
          skipped: 0,
        },
        errors: [],
      };

      mockReconciliationService.getReconciliationSummary.mockResolvedValue(summary);

      const res = await request(app).get('/api/admin/audit/reconciliation/summary');

      expect(res.status).toBe(200);
      expect(res.body).toEqual(summary);
    });

    it('returns zero counts with status "ok" when no reconciliation has run', async () => {
      authAs(TENANT_A);

      mockReconciliationService.getReconciliationSummary.mockResolvedValue({
        status: 'ok',
        tenantId: TENANT_A,
        startedAt: null,
        completedAt: null,
        counts: {
          checked: 0,
          matched: 0,
          mismatched: 0,
          repaired: 0,
          skipped: 0,
        },
        errors: [],
      });

      const res = await request(app).get('/api/admin/audit/reconciliation/summary');

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.counts.checked).toBe(0);
      expect(res.body.errors).toEqual([]);
    });

    it('propagates failures explicitly', async () => {
      authAs(TENANT_A);

      mockReconciliationService.getReconciliationSummary.mockRejectedValue(
        new Error('summary lookup failed'),
      );

      const res = await request(app).get('/api/admin/audit/reconciliation/summary');

      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(res.body).toMatchObject({
        error: expect.stringContaining('summary'),
      });
    });
  });

  // -------------------------------------------------------------------------
  // Tenant boundary enforcement
  // -------------------------------------------------------------------------

  describe('tenant boundaries', () => {
    it('rejects cross-tenant access when a tenantId in the body differs from the caller tenant', async () => {
      authAs(TENANT_A);

      const res = await request(app)
        .post('/api/admin/audit/reconciliation')
        .send({ tenantId: TENANT_B });

      expect(res.status).toBe(403);
      expect(mockReconciliationService.runReconciliation).not.toHaveBeenCalled();
    });

    it('scopes the summary lookup to the authenticated tenant and never leaks another tenant', async () => {
      authAs(TENANT_A);

      mockReconciliationService.getReconciliationSummary.mockResolvedValue({
        status: 'ok',
        tenantId: TENANT_A,
        startedAt: null,
        completedAt: null,
        counts: {
          checked: 0,
          matched: 0,
          mismatched: 0,
          repaired: 0,
          skipped: 0,
        },
        errors: [],
      });

      const res = await request(app)
        .get('/api/admin/audit/reconciliation/summary')
        .query({ tenantId: TENANT_B });

      expect(res.status).toBe(200);
      expect(res.body.tenantId).toBe(TENANT_A);
      expect(mockReconciliationService.getReconciliationSummary).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: TENANT_A }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // Auth / role checks
  // -------------------------------------------------------------------------

  describe('authentication and authorization', () => {
    it('rejects unauthenticated requests with 401', async () => {
      unauthenticated();

      const res = await request(app)
        .post('/api/admin/audit/reconciliation')
        .send({ tenantId: TENANT_A });

      expect(res.status).toBe(401);
      expect(mockReconciliationService.runReconciliation).not.toHaveBeenCalled();
    });

    it('rejects non-admin users with 403', async () => {
      authAs(TENANT_A, 'user');

      const res = await request(app)
        .post('/api/admin/audit/reconciliation')
        .send({ tenantId: TENANT_A });

      expect(res.status).toBe(403);
      expect(mockReconciliationService.runReconciliation).not.toHaveBeenCalled();
    });

    it('rejects unauthenticated summary requests with 401', async () => {
      unauthenticated();

      const res = await request(app).get('/api/admin/audit/reconciliation/summary');

      expect(res.status).toBe(401);
      expect(mockReconciliationService.getReconciliationSummary).not.toHaveBeenCalled();
    });

    it('rejects non-admin summary requests with 403', async () => {
      authAs(TENANT_A, 'user');

      const res = await request(app).get('/api/admin/audit/reconciliation/summary');

      expect(res.status).toBe(403);
      expect(mockReconciliationService.getReconciliationSummary).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Idempotency replay behavior
  // -------------------------------------------------------------------------

  describe('idempotency', () => {
    it('replays the stored summary for a repeated Idempotency-Key without re-running reconciliation', async () => {
      authAs(TENANT_A);

      const summary = {
        status: 'ok',
        tenantId: TENANT_A,
        startedAt: '2024-01-15T10:00:00.000Z',
        completedAt: '2024-01-15T10:00:05.000Z',
        counts: {
          checked: 3,
          matched: 3,
          mismatched: 0,
          repaired: 0,
          skipped: 0,
        },
        errors: [],
      };

      mockReconciliationService.runReconciliation.mockResolvedValue(summary);

      const first = await request(app)
        .post('/api/admin/audit/reconciliation')
        .set('Idempotency-Key', 'idem-replay-1')
        .send({ tenantId: TENANT_A });

      const second = await request(app)
        .post('/api/admin/audit/reconciliation')
        .set('Idempotency-Key', 'idem-replay-1')
        .send({ tenantId: TENANT_A });

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.body).toEqual(first.body);
      expect(mockReconciliationService.runReconciliation).toHaveBeenCalledTimes(1);
    });

    it('treats different Idempotency-Keys as distinct requests', async () => {
      authAs(TENANT_A);

      const summary = {
        status: 'ok',
        tenantId: TENANT_A,
        startedAt: '2024-01-15T10:00:00.000Z',
        completedAt: '2024-01-15T10:00:05.000Z',
        counts: {
          checked: 1,
          matched: 1,
          mismatched: 0,
          repaired: 0,
          skipped: 0,
        },
        errors: [],
      };

      mockReconciliationService.runReconciliation.mockResolvedValue(summary);

      await request(app)
        .post('/api/admin/audit/reconciliation')
        .set('Idempotency-Key', 'idem-a')
        .send({ tenantId: TENANT_A });

      await request(app)
        .post('/api/admin/audit/reconciliation')
        .set('Idempotency-Key', 'idem-b')
        .send({ tenantId: TENANT_A });

      expect(mockReconciliationService.runReconciliation).toHaveBeenCalledTimes(2);
    });
  });
});