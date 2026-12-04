import 'express-async-errors';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import request from 'supertest';
import express from 'express';
import { errorHandler, requestIdMiddleware } from '../../src/http/middleware/index.js';
import { GUEST_ACCOUNT, MEMBER, MEMBER_ID, OTHER_ACCOUNT } from '../http/fake-auth.js';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import '../setup.js';

vi.mock('../../src/modules/season-road/season-road.service.js', () => ({ roadFor: vi.fn() }));
vi.mock('../../src/modules/store/real-money.service.js', () => ({ realMoneyService: { catchUpSeasonPass: vi.fn().mockResolvedValue(0) } }));
vi.mock('../../src/http/middleware/auth.js', async (orig) => {
  const real = await orig<typeof import('../../src/http/middleware/auth.js')>();
  return { ...real, ...(await import('../http/fake-auth.js')).fakeAuth(real) };
});

const { seasonRoadRoutes } = await import('../../src/modules/season-road/season-road.routes.js');
const { roadFor } = await import('../../src/modules/season-road/season-road.service.js');
const { realMoneyService } = await import('../../src/modules/store/real-money.service.js');

describe('GET /api/v1/season-road/me', () => {
  let app: Server;
  beforeAll(async () => {
    const server = express();
    server.use(express.json());
    server.use(requestIdMiddleware);
    server.use('/api/v1/season-road', seasonRoadRoutes);
    server.use(errorHandler);
    app = await listenOnLoopback(server);
  });
  afterAll(() => closeServer(app));
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('needs a signed-in caller', async () => {
    expect((await request(app).get('/api/v1/season-road/me')).status).toBe(401);
    expect(roadFor).not.toHaveBeenCalled();
  });

  it('another account signed in (X-Expected-User): 409 account_mismatch, nothing runs', async () => {
    const res = await request(app).get('/api/v1/season-road/me').set(OTHER_ACCOUNT);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('account_mismatch');
    expect(roadFor).not.toHaveBeenCalled();
  });

  it("returns the caller's Road, uncached, with the Season Pass catch-up wired in", async () => {
    const view = { enabled: true, seasonId: 1, roadSeason: 3, xp: 900, level: 6, maxLevel: 50, levelXp: 750, nextLevelXp: 1000, complete: false, passOwned: false, levels: [] };
    (roadFor as Mock).mockResolvedValue(view);
    const res = await request(app).get('/api/v1/season-road/me').set(MEMBER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(view);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(roadFor).toHaveBeenCalledWith(MEMBER_ID, { passCatchUp: expect.any(Function) });
    const { passCatchUp } = (roadFor as Mock).mock.calls[0]![1] as { passCatchUp: (u: string) => Promise<unknown> };
    await passCatchUp(MEMBER_ID);
    // Every season's passes, not only the current Road's.
    expect(realMoneyService.catchUpSeasonPass).toHaveBeenCalledWith(MEMBER_ID);
  });

  it('returns { enabled: false } while switched off', async () => {
    (roadFor as Mock).mockResolvedValue({ enabled: false });
    const res = await request(app).get('/api/v1/season-road/me').set(MEMBER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: false });
  });

  it('refuses a guest', async () => {
    const res = await request(app).get('/api/v1/season-road/me').set(GUEST_ACCOUNT);
    expect(res.status).toBe(403);
    expect(roadFor).not.toHaveBeenCalled();
  });
});
