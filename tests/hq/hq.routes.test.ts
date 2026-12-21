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
vi.mock('../../src/modules/hq/hq.service.js', () => ({
  assertValidCron: vi.fn(),
  assertValidTimezone: vi.fn(),
  hqService: {
    overview: vi.fn(),
    departments: vi.fn(),
    pulse: vi.fn(),
    acceptProposal: vi.fn(),
    declineProposal: vi.fn(),
    listMembers: vi.fn(),
    createMember: vi.fn(),
    getMember: vi.fn(),
    updateMember: vi.fn(),
    syncHumans: vi.fn(),
    listTasks: vi.fn(),
    createTask: vi.fn(),
    getTask: vi.fn(),
    updateTask: vi.fn(),
    approveTask: vi.fn(),
    rejectTask: vi.fn(),
    runTask: vi.fn(),
    postMessage: vi.fn(),
    listRuns: vi.fn(),
    getRun: vi.fn(),
    listEvents: vi.fn(),
    listSchedules: vi.fn(),
    createSchedule: vi.fn(),
    updateSchedule: vi.fn(),
    deleteSchedule: vi.fn(),
    runScheduleNow: vi.fn(),
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
    inbox: vi.fn(),
    markInboxRead: vi.fn(),
    director: vi.fn(),
    directorChat: vi.fn(),
    sendDirectorChat: vi.fn(),
    resolveEscalation: vi.fn(),
  },
}));

vi.mock('../../src/modules/hq/hq.goals.service.js', () => ({
  hqGoalsService: { list: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn() },
}));
vi.mock('../../src/modules/hq/hq.standup.service.js', () => ({
  hqStandupService: { standup: vi.fn(), run: vi.fn() },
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
import { hqService } from '../../src/modules/hq/hq.service.js';

const USER = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const TASK = '11111111-1111-4111-8111-111111111111';
const MEMBER = '22222222-2222-4222-8222-222222222222';
const svc = hqService as unknown as Record<string, Mock>;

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

  describe('v3', () => {
    it("humans can't PATCH a task into 'proposed'", async () => {
      const res = await request(app).patch(`/api/v1/admin/hq/tasks/${TASK}`).send({ status: 'proposed' });
      expect(res.status).toBe(422);
      expect(svc.updateTask).not.toHaveBeenCalled();
    });
  });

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

  it('POST /tasks validates and returns 201', async () => {
    svc.createTask.mockResolvedValueOnce({ id: TASK });
    const ok = await request(app).post('/api/v1/admin/hq/tasks').send({ title: 'Plan posts', assigneeId: MEMBER, priority: 1 });
    expect(ok.status).toBe(201);
    expect(svc.createTask).toHaveBeenCalledWith(expect.objectContaining({ title: 'Plan posts', priority: 1 }), USER);

    const bad = await request(app).post('/api/v1/admin/hq/tasks').send({ title: '', status: 'done' });
    expect(bad.status).toBe(422);
  });

  it('PATCH /members/:id rejects unknown tool groups', async () => {
    const res = await request(app).patch(`/api/v1/admin/hq/members/${MEMBER}`).send({ tools: ['bash'] });
    expect(res.status).toBe(422);
  });

  it('PATCH /settings rejects an empty body and bounds concurrency', async () => {
    expect((await request(app).patch('/api/v1/admin/hq/settings').send({})).status).toBe(422);
    expect((await request(app).patch('/api/v1/admin/hq/settings').send({ maxConcurrentRuns: 50 })).status).toBe(422);
    svc.updateSettings.mockResolvedValueOnce({ paused: true });
    const ok = await request(app).patch('/api/v1/admin/hq/settings').send({ paused: true, pausedReason: 'night' });
    expect(ok.status).toBe(200);
  });
});
