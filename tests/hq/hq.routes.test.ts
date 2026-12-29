import 'express-async-errors';
import { beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import request from 'supertest';
import express, { type Express } from 'express';
import { requestIdMiddleware, errorHandler } from '../../src/http/middleware/index.js';
import '../setup.js';

vi.mock('../../src/modules/hq/hq.main-numbers.js', () => ({ hqMainNumbers: { get: vi.fn() } }));
vi.mock('../../src/modules/partner-stats/index.js', () => ({ getTableDerbyDashboard: vi.fn() }));
vi.mock('../../src/modules/hq-money/hq-money.service.js', async (original) => ({
  ...(await original<typeof import('../../src/modules/hq-money/hq-money.service.js')>()),
  hqMoneyService: { sales: vi.fn(), purchases: vi.fn(), stripe: vi.fn() },
}));
vi.mock('../../src/modules/hq/hq.analytics.service.js', () => ({
  hqAnalyticsService: { analytics: vi.fn(), posthog: vi.fn() },
}));

vi.mock('../../src/http/middleware/auth.js', () => ({
  authMiddleware: vi.fn((req, _res, next) => {
    req.user = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', role: 'admin' };
    req.identity = { provider: 'test', subject: 'test-sub' };
    next();
  }),
}));

vi.mock('../../src/http/middleware/require-role.js', () => ({
  requireRole: vi.fn(() => (_req: unknown, _res: unknown, next: () => void) => next()),
}));

import { adminHqRoutes } from '../../src/http/routes/admin-hq.routes.js';

describe('admin HQ routes', () => {
  let app: Express;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use(requestIdMiddleware);
    app.use('/api/v1/admin/hq', adminHqRoutes);
    app.use(errorHandler);
  });

  beforeEach(() => vi.clearAllMocks());

  it('GET /analytics/main returns the main numbers', async () => {
    const { hqMainNumbers } = await import('../../src/modules/hq/hq.main-numbers.js');
    (hqMainNumbers.get as Mock).mockResolvedValue({ registered: 12 });
    const res = await request(app).get('/api/v1/admin/hq/analytics/main');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ registered: 12 });
  });

  it('GET /partners/table-derby returns Table Derby\'s dashboard', async () => {
    const { getTableDerbyDashboard } = await import('../../src/modules/partner-stats/index.js');
    (getTableDerbyDashboard as Mock).mockResolvedValue({ day: '2026-12-17', totalUsers: 2000 });
    const res = await request(app).get('/api/v1/admin/hq/partners/table-derby');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ day: '2026-12-17', totalUsers: 2000 });
  });

  it('GET /money: sales, purchases and Stripe, with checked queries', async () => {
    const { hqMoneyService } = await import('../../src/modules/hq-money/index.js');
    for (const fn of [hqMoneyService.sales, hqMoneyService.purchases, hqMoneyService.stripe]) (fn as Mock).mockResolvedValue({ ok: true });
    expect((await request(app).get('/api/v1/admin/hq/money')).body).toEqual({ ok: true });
    expect(hqMoneyService.sales).toHaveBeenCalledWith({ days: 30 });
    await request(app).get('/api/v1/admin/hq/money/purchases?filter=returned&page=2');
    expect(hqMoneyService.purchases).toHaveBeenCalledWith({ filter: 'returned', page: 2 });
    await request(app).get('/api/v1/admin/hq/money/stripe?days=7');
    expect(hqMoneyService.stripe).toHaveBeenCalledWith({ days: 7 });
    expect((await request(app).get('/api/v1/admin/hq/money?days=0')).status).toBe(422);
    expect((await request(app).get('/api/v1/admin/hq/money/purchases?filter=x')).status).toBe(422);
  });

  it('the old agent board has no routes left', async () => {
    for (const path of ['overview', 'tasks', 'members', 'director', 'goals', 'standup', 'builds', 'settings']) {
      expect((await request(app).get(`/api/v1/admin/hq/${path}`)).status).toBe(404);
    }
    expect((await request(app).post('/api/v1/admin/hq/tasks').send({})).status).toBe(404);
    expect((await request(app).patch('/api/v1/admin/hq/tasks/x').send({})).status).toBe(404);
    expect((await request(app).delete('/api/v1/admin/hq/members/x')).status).toBe(404);
  });
});
