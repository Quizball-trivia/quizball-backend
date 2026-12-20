import 'express-async-errors';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { errorHandler, requestIdMiddleware } from '../../src/http/middleware/index.js';
import '../setup.js';

const s = vi.hoisted(() => ({
  member: { kind: 'human', status: 'active', is_founder: false, name: 'Tamar' } as Record<string, unknown>,
  care: vi.fn(), writer: vi.fn(), ask: vi.fn(), cancel: vi.fn(), setEnabled: vi.fn(),
}));

vi.mock('../../src/http/middleware/auth.js', async (original) => ({
  ...(await original<typeof import('../../src/http/middleware/auth.js')>()),
  authMiddleware: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', role: 'admin', nickname: 'admin1' } as Request['user'];
    next();
  },
}));
vi.mock('../../src/http/middleware/require-role.js', () => ({ requireRole: () => (_req: Request, _res: Response, next: NextFunction) => next() }));
vi.mock('../../src/modules/hq/hq.service.js', async (original) => ({
  ...(await original<typeof import('../../src/modules/hq/hq.service.js')>()),
  hqService: { actingMember: async () => s.member },
}));
vi.mock('../../src/modules/harness/harness.content-care.js', () => ({ contentCare: { switchOn: async (...a: unknown[]) => { s.care(...a); return { on: a[0] }; } } }));
vi.mock('../../src/modules/harness/harness.content-writer.js', () => ({ MAX_OPEN_REQUESTS: 10, REQUESTS_LOCK: 'content_write_requests', contentWriter: { switchOn: async (...a: unknown[]) => { s.writer(...a); return { on: a[0] }; } } }));
vi.mock('../../src/modules/harness/harness.ranked-runway.js', async (original) => ({
  ...(await original<typeof import('../../src/modules/harness/harness.ranked-runway.js')>()),
  rankedRunway: { ask: async (...a: unknown[]) => { s.ask(...a); return { id: 'x' }; }, cancel: async (...a: unknown[]) => { s.cancel(...a); return { ok: true }; } },
}));
vi.mock('../../src/modules/room/games/zone-match/zone-match.hq.js', async (original) => {
  const actual = await original<typeof import('../../src/modules/room/games/zone-match/zone-match.hq.js')>();
  return { ...actual, kickOffHqController: { ...actual.kickOffHqController, setEnabled: async (req: Request, res: Response) => { s.setEnabled(req.user?.nickname); res.json({ ok: true }); } } };
});

import { adminKickOffRoutes } from '../../src/http/routes/admin-kick-off.routes.js';

describe('Kick Off HQ routes: who may change what', () => {
  let app: Express;
  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use(requestIdMiddleware);
    app.use('/k', adminKickOffRoutes);
    app.use(errorHandler);
  });
  beforeEach(() => {
    vi.clearAllMocks();
    s.member = { kind: 'human', status: 'active', is_founder: false, name: 'Tamar' };
  });

  const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const changes = () => [
    request(app).post('/k/write').send({ categoryId: 'c1', wanted: 10, kind: 'mcq' }),
    request(app).delete(`/k/write/${id}`),
    request(app).put('/k/items/zm-1').send({ enabled: false, hash: 'a'.repeat(32), revision: '1766145600000000' }),
  ];

  it('an active member orders, cancels and switches questions, named as themselves', async () => {
    const codes = await Promise.all(changes().map(async (r) => (await r).status));
    expect(codes.every((c) => c < 400)).toBe(true);
    expect(s.setEnabled).toHaveBeenCalledWith('Tamar');
  });

  it('an agent or archived member changes nothing', async () => {
    for (const member of [{ kind: 'agent', status: 'active' }, { kind: 'human', status: 'archived' }]) {
      s.member = member;
      for (const r of changes()) expect((await r).status).toBe(403);
    }
    expect(s.ask).not.toHaveBeenCalled();
    expect(s.cancel).not.toHaveBeenCalled();
    expect(s.setEnabled).not.toHaveBeenCalled();
  });

  it('only the founder switches the daily check and the daily writer', async () => {
    expect((await request(app).put('/k/care').send({ on: true })).status).toBe(403);
    expect((await request(app).put('/k/write/daily').send({ on: true })).status).toBe(403);
    expect(s.care).not.toHaveBeenCalled();
    s.member = { ...s.member, is_founder: true };
    expect((await request(app).put('/k/care').send({ on: true })).status).toBe(200);
    expect((await request(app).put('/k/write/daily').send({ on: true })).status).toBe(200);
    expect(s.care).toHaveBeenCalledWith(true, 'Tamar');
    expect(s.writer).toHaveBeenCalledWith(true, 'Tamar');
  });
});
