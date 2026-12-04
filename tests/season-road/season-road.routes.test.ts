import 'express-async-errors';
import { beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import request from 'supertest';
import express, { type Express } from 'express';
import { errorHandler, requestIdMiddleware } from '../../src/http/middleware/index.js';
import '../setup.js';

const auth = vi.hoisted(() => ({ guest: false }));

vi.mock('../../src/modules/season-road/season-road.service.js', () => ({ roadFor: vi.fn() }));
vi.mock('../../src/modules/store/real-money.service.js', () => ({ realMoneyService: { catchUpSeasonPass: vi.fn().mockResolvedValue(0) } }));
vi.mock('../../src/http/middleware/auth.js', () => ({
  authMiddleware: vi.fn((req, _res, next) => {
    req.user = { id: 'road-user', role: 'user', is_guest: auth.guest };
    req.identity = { provider: 'test', subject: 'test-sub' };
    next();
  }),
  optionalAuthMiddleware: vi.fn((_req, _res, next) => next()),
}));

const { seasonRoadRoutes } = await import('../../src/modules/season-road/season-road.routes.js');
const { roadFor } = await import('../../src/modules/season-road/season-road.service.js');
const { realMoneyService } = await import('../../src/modules/store/real-money.service.js');

describe('GET /api/v1/season-road/me', () => {
  let app: Express;
  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use(requestIdMiddleware);
    app.use('/api/v1/season-road', seasonRoadRoutes);
    app.use(errorHandler);
  });
  beforeEach(() => {
    vi.clearAllMocks();
    auth.guest = false;
  });

  it("returns the caller's Road, uncached, with the Season Pass catch-up wired in", async () => {
    const view = { enabled: true, seasonId: 1, roadSeason: 3, xp: 900, level: 6, maxLevel: 50, levelXp: 750, nextLevelXp: 1000, complete: false, passOwned: false, levels: [] };
    (roadFor as Mock).mockResolvedValue(view);
    const res = await request(app).get('/api/v1/season-road/me');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(view);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(roadFor).toHaveBeenCalledWith('road-user', { passCatchUp: expect.any(Function) });
    const { passCatchUp } = (roadFor as Mock).mock.calls[0]![1] as { passCatchUp: (u: string) => Promise<unknown> };
    await passCatchUp('road-user');
    // Every season's passes, not only the current Road's.
    expect(realMoneyService.catchUpSeasonPass).toHaveBeenCalledWith('road-user');
  });

  it('returns { enabled: false } while switched off', async () => {
    (roadFor as Mock).mockResolvedValue({ enabled: false });
    const res = await request(app).get('/api/v1/season-road/me');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: false });
  });

  it('refuses a guest', async () => {
    auth.guest = true;
    const res = await request(app).get('/api/v1/season-road/me');
    expect(res.status).toBe(403);
    expect(roadFor).not.toHaveBeenCalled();
  });
});
