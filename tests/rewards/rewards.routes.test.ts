import 'express-async-errors';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import request from 'supertest';
import express from 'express';
import { errorHandler, requestIdMiddleware } from '../../src/http/middleware/index.js';
import { GUEST_ACCOUNT, MEMBER, MEMBER_ID, OTHER_ACCOUNT } from '../http/fake-auth.js';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import '../setup.js';

const db = await vi.hoisted(async () => (await import('../http/db-tripwire.js')).dbTripwire());
vi.mock('../../src/db/index.js', async (orig) => ({ ...(await orig<typeof import('../../src/db/index.js')>()), sql: db.sql }));
vi.mock('../../src/http/middleware/auth.js', async (orig) => {
  const real = await orig<typeof import('../../src/http/middleware/auth.js')>();
  return { ...real, ...(await import('../http/fake-auth.js')).fakeAuth(real) };
});
vi.mock('../../src/modules/guest/guest.middleware.js', async () => {
  const { AuthenticationError } = await import('../../src/core/errors.js');
  return {
    guestAuthMiddleware: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
      if (req.headers['x-guest-token'] !== 'guest-token') return next(new AuthenticationError('Invalid guest session'));
      req.guest = { id: 'guest-1', locale: 'en', linkedUserId: null } as express.Request['guest'];
      next();
    },
  };
});
// The real functions run unless a test answers for them (they decide "switched off" before any query).
vi.mock('../../src/modules/rewards/rewards.read.js', async (orig) => {
  const real = await orig<typeof import('../../src/modules/rewards/rewards.read.js')>();
  return { ...real, rewardsState: vi.fn(real.rewardsState), setTimeZone: vi.fn(real.setTimeZone) };
});
vi.mock('../../src/modules/rewards/rewards.guest.js', async (orig) => {
  const real = await orig<typeof import('../../src/modules/rewards/rewards.guest.js')>();
  return { ...real, guestTray: vi.fn(real.guestTray) };
});
vi.mock('../../src/modules/rewards/streak.service.js', async (orig) => {
  const real = await orig<typeof import('../../src/modules/rewards/streak.service.js')>();
  return { ...real, buyStreakFreeze: vi.fn(real.buyStreakFreeze), repairStreak: vi.fn(real.repairStreak) };
});

const { rewardsRoutes } = await import('../../src/http/routes/rewards.routes.js');
const { setRewardsEnabledForTests } = await import('../../src/modules/rewards/rewards.service.js');
const { rewardsState, setTimeZone } = await import('../../src/modules/rewards/rewards.read.js');
const { guestTray } = await import('../../src/modules/rewards/rewards.guest.js');
const { buyStreakFreeze, repairStreak } = await import('../../src/modules/rewards/streak.service.js');
const { authCalls } = (await import('../../src/http/middleware/auth.js')) as unknown as { authCalls: { n: number } };

const purchase = { state: { enabled: true }, coins: 300, replay: false };

describe('/api/v1/rewards routes', () => {
  let app: Server;
  beforeAll(async () => {
    const server = express();
    server.use(express.json());
    server.use(requestIdMiddleware);
    server.use('/api/v1/rewards', rewardsRoutes);
    server.use(errorHandler);
    app = await listenOnLoopback(server);
  });
  afterAll(async () => {
    setRewardsEnabledForTests(null);
    await closeServer(app);
  });
  beforeEach(() => {
    vi.clearAllMocks();
    db.reset();
    authCalls.n = 0;
    setRewardsEnabledForTests(true);
  });

  describe('switched off (SEASON3_REWARDS_ENABLED)', () => {
    beforeEach(() => setRewardsEnabledForTests(false));

    it('the streak purchases answer 404 { enabled: false } before sign-in, validation or the database', async () => {
      for (const res of [
        await request(app).post('/api/v1/rewards/streak/freeze').send({ requestId: randomUUID() }),
        await request(app).post('/api/v1/rewards/streak/freeze').set(MEMBER).send({ requestId: 'not-a-uuid' }),
        await request(app).post('/api/v1/rewards/streak/repair').set(MEMBER).send({ requestId: randomUUID(), lostDay: '2026-12-01' }),
      ]) {
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ enabled: false });
      }
      expect(authCalls.n).toBe(0);
      expect(buyStreakFreeze).not.toHaveBeenCalled();
      expect(repairStreak).not.toHaveBeenCalled();
      expect(db.calls).toEqual([]);
    });

    it('the reads answer { enabled: false } for the signed-in caller without a database query', async () => {
      const me = await request(app).get('/api/v1/rewards/me').set(MEMBER);
      expect(me.status).toBe(200);
      expect(me.body).toEqual({ enabled: false });
      const zone = await request(app).post('/api/v1/rewards/time-zone').set(MEMBER).send({ timeZone: 'Asia/Tbilisi' });
      expect(zone.status).toBe(200);
      expect(zone.body).toEqual({ enabled: false });
      const tray = await request(app).get('/api/v1/rewards/guest-tray').set('x-guest-token', 'guest-token');
      expect(tray.status).toBe(200);
      expect(tray.body).toEqual({ enabled: false });
      expect(rewardsState).toHaveBeenCalledWith(MEMBER_ID, undefined);
      expect(db.calls).toEqual([]);
    });
  });

  it('control: switched on, the real read does query (the tripwire sees it)', async () => {
    expect((await request(app).get('/api/v1/rewards/me').set(MEMBER)).status).toBe(500);
    expect(db.calls.length).toBeGreaterThan(0);
  });

  it('needs a signed-in caller (the guest tray a guest session) before anything runs', async () => {
    expect((await request(app).get('/api/v1/rewards/me')).status).toBe(401);
    expect((await request(app).post('/api/v1/rewards/time-zone').send({ timeZone: 'Asia/Tbilisi' })).status).toBe(401);
    expect((await request(app).post('/api/v1/rewards/streak/freeze').send({ requestId: randomUUID() })).status).toBe(401);
    expect((await request(app).post('/api/v1/rewards/streak/repair').send({ requestId: randomUUID(), lostDay: '2026-12-01' })).status).toBe(401);
    expect((await request(app).get('/api/v1/rewards/guest-tray')).status).toBe(401);
    expect((await request(app).get('/api/v1/rewards/guest-tray').set('x-guest-token', 'forged')).status).toBe(401);
    for (const fn of [rewardsState, setTimeZone, buyStreakFreeze, repairStreak, guestTray]) expect(fn).not.toHaveBeenCalled();
    expect(db.calls).toEqual([]);
  });

  it('another account signed in (X-Expected-User): 409 account_mismatch on every signed-in route, nothing runs', async () => {
    for (const res of [
      await request(app).get('/api/v1/rewards/me').set(OTHER_ACCOUNT),
      await request(app).post('/api/v1/rewards/time-zone').set(OTHER_ACCOUNT).send({ timeZone: 'Asia/Tbilisi' }),
      await request(app).post('/api/v1/rewards/streak/freeze').set(OTHER_ACCOUNT).send({ requestId: randomUUID() }),
      await request(app).post('/api/v1/rewards/streak/repair').set(OTHER_ACCOUNT).send({ requestId: randomUUID(), lostDay: '2026-12-01' }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('account_mismatch');
    }
    for (const fn of [rewardsState, setTimeZone, buyStreakFreeze, repairStreak]) expect(fn).not.toHaveBeenCalled();
  });

  it('a purchase intent made for another account (body expectedUserId): 409 account_mismatch, nothing charged', async () => {
    const other = randomUUID();
    for (const res of [
      await request(app).post('/api/v1/rewards/streak/freeze').set(MEMBER).send({ requestId: randomUUID(), expectedUserId: other }),
      await request(app).post('/api/v1/rewards/streak/repair').set(MEMBER).send({ requestId: randomUUID(), lostDay: '2026-12-01', expectedUserId: other }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('account_mismatch');
    }
    expect(buyStreakFreeze).not.toHaveBeenCalled();
    expect(repairStreak).not.toHaveBeenCalled();
  });

  it('validates the query and bodies before the services run', async () => {
    expect((await request(app).get('/api/v1/rewards/me?source=Bad%20Source&ref=x').set(MEMBER)).status).toBe(422);
    expect((await request(app).get(`/api/v1/rewards/me?source=minuto&ref=${'x'.repeat(65)}`).set(MEMBER)).status).toBe(422);
    expect((await request(app).post('/api/v1/rewards/time-zone').set(MEMBER).send({})).status).toBe(422);
    expect((await request(app).post('/api/v1/rewards/time-zone').set(MEMBER).send({ timeZone: 'x'.repeat(65) })).status).toBe(422);
    for (const body of [{}, { requestId: 'nope' }, { requestId: randomUUID(), expectedUserId: 'nope' }]) {
      expect((await request(app).post('/api/v1/rewards/streak/freeze').set(MEMBER).send(body)).status).toBe(422);
    }
    for (const body of [{ requestId: randomUUID() }, { requestId: randomUUID(), lostDay: '1/12/2026' }]) {
      expect((await request(app).post('/api/v1/rewards/streak/repair').set(MEMBER).send(body)).status).toBe(422);
    }
    for (const fn of [rewardsState, setTimeZone, buyStreakFreeze, repairStreak]) expect(fn).not.toHaveBeenCalled();
  });

  it('GET /me: the caller\'s state, with the finish asked about only when both source and ref are given; uncached', async () => {
    const state = { enabled: true, matchday: 3 };
    (rewardsState as Mock).mockResolvedValueOnce(state).mockResolvedValueOnce(state);
    const res = await request(app).get('/api/v1/rewards/me?source=minuto&ref=run-1').set({ ...MEMBER, 'X-Expected-User': MEMBER_ID.toUpperCase() });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(state);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(rewardsState).toHaveBeenLastCalledWith(MEMBER_ID, { source: 'minuto', ref: 'run-1' });
    await request(app).get('/api/v1/rewards/me?source=minuto').set(MEMBER);
    expect(rewardsState).toHaveBeenLastCalledWith(MEMBER_ID, undefined);
  });

  it('POST /time-zone saves the caller\'s zone', async () => {
    (setTimeZone as Mock).mockResolvedValueOnce({ timeZone: 'Asia/Tbilisi', changed: true, zoneChangeFrom: null });
    const res = await request(app).post('/api/v1/rewards/time-zone').set(MEMBER).send({ timeZone: 'Asia/Tbilisi' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ timeZone: 'Asia/Tbilisi', changed: true, zoneChangeFrom: null });
    expect(setTimeZone).toHaveBeenCalledWith(MEMBER_ID, 'Asia/Tbilisi');
  });

  it('POST /streak/freeze and /streak/repair: one purchase per request id, for the caller', async () => {
    const requestId = randomUUID();
    (buyStreakFreeze as Mock).mockResolvedValueOnce(purchase);
    const freeze = await request(app).post('/api/v1/rewards/streak/freeze').set(MEMBER).send({ requestId, expectedUserId: MEMBER_ID.toUpperCase() });
    expect(freeze.status).toBe(200);
    expect(freeze.body).toEqual(purchase);
    expect(freeze.headers['cache-control']).toBe('private, no-store');
    expect(buyStreakFreeze).toHaveBeenCalledWith(MEMBER_ID, requestId);
    (repairStreak as Mock).mockResolvedValueOnce(purchase);
    const repair = await request(app).post('/api/v1/rewards/streak/repair').set(MEMBER).send({ requestId, lostDay: '2026-12-01' });
    expect(repair.status).toBe(200);
    expect(repairStreak).toHaveBeenCalledWith(MEMBER_ID, requestId, '2026-12-01');
  });

  it('GET /guest-tray: the guest session\'s tray', async () => {
    const tray = { matchday: 1, debut: true, coins: 50, claimed: false };
    (guestTray as Mock).mockResolvedValueOnce(tray);
    const res = await request(app).get('/api/v1/rewards/guest-tray').set('x-guest-token', 'guest-token');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(tray);
    expect(guestTray).toHaveBeenCalledWith('guest-1');
  });

  it('a guest account reaches the reads (the service answers { enabled: false } for non-members)', async () => {
    (rewardsState as Mock).mockResolvedValueOnce(null);
    const res = await request(app).get('/api/v1/rewards/me').set(GUEST_ACCOUNT);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: false });
  });
});
