import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';

// ---------------------------------------------------------------------------
// In-memory stores used by the mocked modules below. They are reset before
// every test so each case is fully isolated.
// ---------------------------------------------------------------------------

type AuditEvent = {
  id: string;
  tenantId: string;
  action: string;
  actorId: string | null;
  targetId: string | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
};

type ApiKeyRecord = {
  id: string;
  tenantId: string;
  name: string;
  prefix: string;
  hashedKey: string;
  createdAt: Date;
  revokedAt: Date | null;
  rotatedFromId: string | null;
  rotatedAt: Date | null;
};

const state: {
  auditEvents: AuditEvent[];
  apiKeys: ApiKeyRecord[];
  tokenStatsCalls: number;
} = {
  auditEvents: [],
  apiKeys: [],
  tokenStatsCalls: 0,
};

// ---------------------------------------------------------------------------
// Mocked dependencies. The route module is expected to import these; the
// mocks keep the tests focused on HTTP-level behavior.
// ---------------------------------------------------------------------------

vi.mock('../../middleware/auth', () => ({
  requireAuth: (req: any, _res: any, next: any) => {
    const role = req.headers['x-test-role'];
    const tenant = req.headers['x-test-tenant'];
    const user = req.headers['x-test-user'];
    if (!role || !tenant || !user) {
      return next();
    }
    req.user = {
      id: String(user),
      tenantId: String(tenant),
      role: String(role),
    };
    return next();
  },
  requireRole: (...roles: string[]) => (req: any, res: any, next: any) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    return next();
  },
}));

vi.mock('../../services/auditService', () => ({
  listAuditEvents: vi.fn(async (tenantId: string, opts: any) => {
    const filtered = state.auditEvents.filter((e) => e.tenantId === tenantId);
    const limit = opts?.limit ?? 50;
    const offset = opts?.offset ?? 0;
    return {
      items: filtered.slice(offset, offset + limit),
      total: filtered.length,
    };
  }),
  getTokenStatistics: vi.fn(async (tenantId: string) => {
    state.tokenStatsCalls += 1;
    return {
      tenantId,
      totalTokens: 1234,
      activeTokens: 1000,
      revokedTokens: 234,
      generatedAt: '2024-01-01T00:00:00.000Z',
    };
  }),
}));

vi.mock('../../services/apiKeyService', () => ({
  listApiKeyRotationHistory: vi.fn(async (tenantId: string, opts: any) => {
    const filtered = state.apiKeys
      .filter((k) => k.tenantId === tenantId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const limit = opts?.limit ?? 50;
    const offset = opts?.offset ?? 0;
    return {
      items: filtered.slice(offset, offset + limit).map((k) => ({
        id: k.id,
        name: k.name,
        prefix: k.prefix,
        createdAt: k.createdAt.toISOString(),
        revokedAt: k.revokedAt ? k.revokedAt.toISOString() : null,
        rotatedFromId: k.rotatedFromId,
        rotatedAt: k.rotatedAt ? k.rotatedAt.toISOString() : null,
      })),
      total: filtered.length,
    };
  }),
}));

// Import the router under test after mocks are registered.
import adminAuditRouter from './audit';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/admin/audit', adminAuditRouter);
  return app;
}

function makeEvent(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id: crypto.randomUUID(),
    tenantId: 'tenant-a',
    action: 'token.created',
    actorId: 'user-1',
    targetId: 'token-1',
    metadata: { source: 'test' },
    createdAt: new Date('2024-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeApiKey(overrides: Partial<ApiKeyRecord> = {}): ApiKeyRecord {
  return {
    id: crypto.randomUUID(),
    tenantId: 'tenant-a',
    name: 'primary',
    prefix: 'ak_test',
    hashedKey: crypto.createHash('sha256').update('raw-secret-value').digest('hex'),
    createdAt: new Date('2024-01-01T00:00:00.000Z'),
    revokedAt: null,
    rotatedFromId: null,
    rotatedAt: null,
    ...overrides,
  };
}

describe('admin audit routes: conditional token statistics', () => {
  beforeEach(() => {
    state.auditEvents = [];
    state.apiKeys = [];
    state.tokenStatsCalls = 0;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns 200 with an ETag on the first token statistics request', async () => {
    const app = buildApp();
    const res = await request(app)
      .get('/admin/audit/token-statistics')
      .set('x-test-role', 'admin')
      .set('x-test-tenant', 'tenant-a')
      .set('x-test-user', 'user-1');

    expect(res.status).toBe(200);
    expect(res.headers.etag).toBeTruthy();
    expect(res.body).toMatchObject({
      tenantId: 'tenant-a',
      totalTokens: 1234,
      activeTokens: 1000,
      revokedTokens: 234,
    });
    expect(state.tokenStatsCalls).toBe(1);
  });

  it('returns 304 when If-None-Match matches the current ETag', async () => {
    const app = buildApp();
    const first = await request(app)
      .get('/admin/audit/token-statistics')
      .set('x-test-role', 'admin')
      .set('x-test-tenant', 'tenant-a')
      .set('x-test-user', 'user-1');

    expect(first.status).toBe(200);
    const etag = first.headers.etag;
    expect(etag).toBeTruthy();

    const second = await request(app)
      .get('/admin/audit/token-statistics')
      .set('x-test-role', 'admin')
      .set('x-test-tenant', 'tenant-a')
      .set('x-test-user', 'user-1')
      .set('If-None-Match', etag);

    expect(second.status).toBe(304);
    expect(second.text).toBe('');
  });

  it('returns 200 when If-None-Match is stale or mismatched', async () => {
    const app = buildApp();
    const res = await request(app)
      .get('/admin/audit/token-statistics')
      .set('x-test-role', 'admin')
      .set('x-test-tenant', 'tenant-a')
      .set('x-test-user', 'user-1')
      .set('If-None-Match', '"stale-etag-value"');

    expect(res.status).toBe(200);
    expect(res.headers.etag).toBeTruthy();
    expect(res.body.totalTokens).toBe(1234);
  });

  it('scopes token statistics to the authenticated tenant', async () => {
    const app = buildApp();
    const res = await request(app)
      .get('/admin/audit/token-statistics')
      .set('x-test-role', 'admin')
      .set('x-test-tenant', 'tenant-b')
      .set('x-test-user', 'user-2');

    expect(res.status).toBe(200);
    expect(res.body.tenantId).toBe('tenant-b');
  });

  it('rejects unauthenticated requests with 401', async () => {
    const app = buildApp();
    const res = await request(app).get('/admin/audit/token-statistics');
    expect(res.status).toBe(401);
  });

  it('rejects non-admin roles with 403', async () => {
    const app = buildApp();
    const res = await request(app)
      .get('/admin/audit/token-statistics')
      .set('x-test-role', 'viewer')
      .set('x-test-tenant', 'tenant-a')
      .set('x-test-user', 'user-1');
    expect(res.status).toBe(403);
  });
});

describe('admin audit routes: API-key rotation history', () => {
  beforeEach(() => {
    state.auditEvents = [];
    state.apiKeys = [];
    state.tokenStatsCalls = 0;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns rotation history for the authenticated tenant', async () => {
    const oldKey = makeApiKey({
      tenantId: 'tenant-a',
      name: 'old-key',
      prefix: 'ak_old',
      createdAt: new Date('2024-01-01T00:00:00.000Z'),
      revokedAt: new Date('2024-02-01T00:00:00.000Z'),
    });
    const newKey = makeApiKey({
      tenantId: 'tenant-a',
      name: 'new-key',
      prefix: 'ak_new',
      createdAt: new Date('2024-02-01T00:00:00.000Z'),
      rotatedFromId: oldKey.id,
      rotatedAt: new Date('2024-02-01T00:00:00.000Z'),
    });
    state.apiKeys.push(oldKey, newKey);

    const app = buildApp();
    const res = await request(app)
      .get('/admin/audit/api-keys/rotation-history')
      .set('x-test-role', 'admin')
      .set('x-test-tenant', 'tenant-a')
      .set('x-test-user', 'user-1');

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.items)).toBe(true);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.total).toBe(2);
    const ids = res.body.items.map((i: any) => i.id);
    expect(ids).toContain(oldKey.id);
    expect(ids).toContain(newKey.id);
  });

  it('never exposes raw key material or hashes in rotation history', async () => {
    const rawSecret = 'raw-secret-value';
    const key = makeApiKey({
      tenantId: 'tenant-a',
      hashedKey: crypto.createHash('sha256').update(rawSecret).digest('hex'),
    });
    state.apiKeys.push(key);

    const app = buildApp();
    const res = await request(app)
      .get('/admin/audit/api-keys/rotation-history')
      .set('x-test-role', 'admin')
      .set('x-test-tenant', 'tenant-a')
      .set('x-test-user', 'user-1');

    expect(res.status).toBe(200);
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(rawSecret);
    expect(serialized).not.toContain(key.hashedKey);
    for (const item of res.body.items) {
      expect(item).not.toHaveProperty('hashedKey');
      expect(item).not.toHaveProperty('key');
      expect(item).not.toHaveProperty('secret');
    }
  });

  it('isolates rotation history by tenant', async () => {
    state.apiKeys.push(
      makeApiKey({ tenantId: 'tenant-a', name: 'a-key' }),
      makeApiKey({ tenantId: 'tenant-b', name: 'b-key' }),
    );

    const app = buildApp();
    const res = await request(app)
      .get('/admin/audit/api-keys/rotation-history')
      .set('x-test-role', 'admin')
      .set('x-test-tenant', 'tenant-a')
      .set('x-test-user', 'user-1');

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].name).toBe('a-key');
  });

  it('supports pagination via limit and offset', async () => {
    for (let i = 0; i < 5; i += 1) {
      state.apiKeys.push(
        makeApiKey({
          tenantId: 'tenant-a',
          name: `key-${i}`,
          createdAt: new Date(Date.UTC(2024, 0, i + 1)),
        }),
      );
    }

    const app = buildApp();
    const res = await request(app)
      .get('/admin/audit/api-keys/rotation-history?limit=2&offset=1')
      .set('x-test-role', 'admin')
      .set('x-test-tenant', 'tenant-a')
      .set('x-test-user', 'user-1');

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.total).toBe(5);
  });

  it('returns 400 for invalid pagination parameters', async () => {
    const app = buildApp();
    const res = await request(app)
      .get('/admin/audit/api-keys/rotation-history?limit=not-a-number&offset=-5')
      .set('x-test-role', 'admin')
      .set('x-test-tenant', 'tenant-a')
      .set('x-test-user', 'user-1');

    expect(res.status).toBe(400);
  });

  it('rejects unauthenticated requests with 401', async () => {
    const app = buildApp();
    const res = await request(app).get('/admin/audit/api-keys/rotation-history');
    expect(res.status).toBe(401);
  });

  it('rejects non-admin roles with 403', async () => {
    const app = buildApp();
    const res = await request(app)
      .get('/admin/audit/api-keys/rotation-history')
      .set('x-test-role', 'viewer')
      .set('x-test-tenant', 'tenant-a')
      .set('x-test-user', 'user-1');
    expect(res.status).toBe(403);
  });
});