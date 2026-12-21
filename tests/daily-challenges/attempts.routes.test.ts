import 'express-async-errors';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import request from 'supertest';
import express from 'express';
import { errorHandler, requestIdMiddleware } from '../../src/http/middleware/index.js';
import { MEMBER, MEMBER_ID, OTHER_ACCOUNT } from '../http/fake-auth.js';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import '../setup.js';

const db = await vi.hoisted(async () => (await import('../http/db-tripwire.js')).dbTripwire());
vi.mock('../../src/db/index.js', async (orig) => ({ ...(await orig<typeof import('../../src/db/index.js')>()), sql: db.sql }));
vi.mock('../../src/http/middleware/auth.js', async (orig) => {
  const real = await orig<typeof import('../../src/http/middleware/auth.js')>();
  return { ...real, ...(await import('../http/fake-auth.js')).fakeAuth(real) };
});

const { dailyChallengesRoutes } = await import('../../src/http/routes/daily-challenges.routes.js');
const { dailyChallengeAttempts } = await import('../../src/modules/daily-challenges/verified/attempt.service.js');
const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
const { setRewardsEnabledForTests } = await import('../../src/modules/rewards/rewards.service.js');
const { config } = await import('../../src/core/config.js');
const { authCalls } = (await import('../../src/http/middleware/auth.js')) as unknown as { authCalls: { n: number } };

const verifiedWas = config.SEASON3_VERIFIED_DAILIES_ENABLED;
const attemptId = randomUUID();
const base = `/api/v1/daily-challenges/attempts/${attemptId}`;
const player = { kind: 'member', userId: MEMBER_ID };
const openBody = { index: 0 };
const actBody = { index: 0, version: 1, action: { type: 'pick', slot: 1 } };
const view = { id: attemptId, challengeType: 'statSniper', version: 2, state: 'playing', itemCount: 3, index: 0, score: 0 };

describe('/api/v1/daily-challenges attempt routes', () => {
  let app: Server;
  let get: MockInstance<typeof dailyChallengeAttempts.get>;
  let open: MockInstance<typeof dailyChallengeAttempts.open>;
  let act: MockInstance<typeof dailyChallengeAttempts.act>;
  beforeAll(async () => {
    const server = express();
    server.use(express.json());
    server.use(requestIdMiddleware);
    server.use('/api/v1/daily-challenges', dailyChallengesRoutes);
    server.use(errorHandler);
    app = await listenOnLoopback(server);
  });
  afterAll(async () => {
    setRewardsEnabledForTests(null);
    config.SEASON3_VERIFIED_DAILIES_ENABLED = verifiedWas;
    await closeServer(app);
  });
  beforeEach(() => {
    db.reset();
    authCalls.n = 0;
    setRewardsEnabledForTests(true);
    config.SEASON3_VERIFIED_DAILIES_ENABLED = true;
    get = vi.spyOn(dailyChallengeAttempts, 'get');
    open = vi.spyOn(dailyChallengeAttempts, 'open');
    act = vi.spyOn(dailyChallengeAttempts, 'act');
  });
  afterEach(() => vi.restoreAllMocks());

  const everyRoute = () => [
    request(app).get(base),
    request(app).post(`${base}/open`).send(openBody),
    request(app).post(`${base}/act`).send(actBody),
  ];
  const servicesNotCalled = () => {
    for (const fn of [get, open, act]) expect(fn).not.toHaveBeenCalled();
  };

  describe.each([
    ['SEASON3_REWARDS_ENABLED off', () => setRewardsEnabledForTests(false)],
    ['SEASON3_VERIFIED_DAILIES_ENABLED off', () => { config.SEASON3_VERIFIED_DAILIES_ENABLED = false; }],
  ])('switched off (%s)', (_name, switchOff) => {
    beforeEach(switchOff);

    it('a signed-in caller with a valid request gets 404 NOT_FOUND from the controller, no service call, no database query', async () => {
      for (const res of [
        await request(app).get(base).set(MEMBER),
        await request(app).post(`${base}/open`).set(MEMBER).send(openBody),
        await request(app).post(`${base}/act`).set(MEMBER).send(actBody),
      ]) {
        expect(res.status).toBe(404);
        expect(res.body.code).toBe('NOT_FOUND');
      }
      servicesNotCalled();
      expect(db.calls).toEqual([]);
    });

    it('sign-in and validation still come first: 401 signed out, 409 for another account, 422 for a bad request', async () => {
      expect((await request(app).get(base)).status).toBe(401);
      expect((await request(app).get(base).set(OTHER_ACCOUNT)).status).toBe(409);
      expect((await request(app).get('/api/v1/daily-challenges/attempts/not-a-uuid').set(MEMBER)).status).toBe(422);
      expect((await request(app).post(`${base}/open`).set(MEMBER).send({})).status).toBe(422);
      expect((await request(app).post(`${base}/act`).set(MEMBER).send({ index: 0 })).status).toBe(422);
      servicesNotCalled();
      expect(db.calls).toEqual([]);
    });
  });

  it('control: switched on, the real service does query (the tripwire sees it)', async () => {
    get.mockRestore();
    expect((await request(app).get(base).set(MEMBER)).status).toBe(500);
    expect(db.calls.length).toBeGreaterThan(0);
  });

  describe('the store app from before Season 3 keeps the browser-judged flow', () => {
    const APP = { ...MEMBER, 'x-quizball-platform': 'android' };
    const session = '/api/v1/daily-challenges/statSniper/session';
    const complete = '/api/v1/daily-challenges/statSniper/complete';
    it('the app starts and completes the classic way; the web, and the packaged Season 3 client, get attempts', async () => {
      const start = vi.spyOn(dailyChallengeAttempts, 'start').mockResolvedValue(view as never);
      const legacyStart = vi.spyOn(dailyChallengesService, 'getChallengeSession').mockResolvedValue({ legacy: true } as never);
      const legacyComplete = vi.spyOn(dailyChallengesService, 'completeChallenge').mockResolvedValue({ completedToday: true } as never);
      expect((await request(app).post(session).set(APP)).body).toEqual({ legacy: true });
      expect((await request(app).post(complete).set(APP).send({ score: 73 })).body).toEqual({ completedToday: true });
      expect(start).not.toHaveBeenCalled();
      for (const headers of [MEMBER, { ...MEMBER, 'x-quizball-platform': 'web' }, { ...APP, Origin: 'http://127.0.0.1:49731' }]) {
        expect((await request(app).post(session).set(headers)).body).toMatchObject({ id: attemptId });
        expect((await request(app).post(complete).set(headers).send({ score: 73 })).status).toBe(409);
      }
      expect(legacyStart).toHaveBeenCalledTimes(1);
      expect(legacyComplete).toHaveBeenCalledTimes(1);
    });
  });

  it('needs a signed-in caller before anything runs', async () => {
    for (const res of everyRoute()) expect((await res).status).toBe(401);
    for (const res of [
      await request(app).get(base).set({ Authorization: 'Bearer forged' }),
      await request(app).post(`${base}/open`).set({ Authorization: 'Bearer forged' }).send(openBody),
      await request(app).post(`${base}/act`).set({ Authorization: 'Bearer forged' }).send(actBody),
    ]) {
      expect(res.status).toBe(401);
    }
    servicesNotCalled();
    expect(db.calls).toEqual([]);
  });

  it('another account signed in (X-Expected-User): 409 account_mismatch on every route, nothing runs', async () => {
    for (const res of [
      await request(app).get(base).set(OTHER_ACCOUNT),
      await request(app).post(`${base}/open`).set(OTHER_ACCOUNT).send(openBody),
      await request(app).post(`${base}/act`).set(OTHER_ACCOUNT).send(actBody),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('account_mismatch');
    }
    expect(authCalls.n).toBe(3);
    servicesNotCalled();
    expect(db.calls).toEqual([]);
  });

  it('validates the attempt id before the service runs', async () => {
    for (const id of ['not-a-uuid', '123', `${attemptId}x`]) {
      const path = `/api/v1/daily-challenges/attempts/${id}`;
      expect((await request(app).get(path).set(MEMBER)).status).toBe(422);
      expect((await request(app).post(`${path}/open`).set(MEMBER).send(openBody)).status).toBe(422);
      expect((await request(app).post(`${path}/act`).set(MEMBER).send(actBody)).status).toBe(422);
    }
    servicesNotCalled();
  });

  it('POST /open validates the body (an item index 0 to 100) before the service runs', async () => {
    for (const body of [{}, { index: -1 }, { index: 101 }, { index: 1.5 }, { index: '0' }, { index: null }]) {
      const res = await request(app).post(`${base}/open`).set(MEMBER).send(body);
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }
    servicesNotCalled();
  });

  it('POST /act validates the body (index, version, an action with a short type) before the service runs', async () => {
    const action = { type: 'pick' };
    for (const body of [
      {},
      { version: 1, action },
      { index: 0, action },
      { index: 0, version: 1 },
      { index: 101, version: 1, action },
      { index: 0, version: -1, action },
      { index: 0, version: 1.5, action },
      { index: 0, version: 1, action: {} },
      { index: 0, version: 1, action: { type: '' } },
      { index: 0, version: 1, action: { type: 'x'.repeat(31) } },
      { index: 0, version: 1, action: { type: 7 } },
      { index: 0, version: 1, action: 'pick' },
      { index: 0, version: 1, action: [action] },
    ]) {
      const res = await request(app).post(`${base}/act`).set(MEMBER).send(body);
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }
    servicesNotCalled();
  });

  it('GET /attempts/:attemptId: the attempt as it stands, for the caller', async () => {
    get.mockResolvedValue({ attempt: view } as never);
    const res = await request(app).get(base).set({ ...MEMBER, 'X-Expected-User': MEMBER_ID.toUpperCase() });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ attempt: view });
    expect(get).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledWith(player, attemptId);
    expect(open).not.toHaveBeenCalled();
    expect(act).not.toHaveBeenCalled();
  });

  it('POST /open: opens the asked item for the caller; extra body fields are dropped; a stale answer passes through', async () => {
    open.mockResolvedValueOnce({ attempt: view } as never).mockResolvedValueOnce({ attempt: view, stale: true } as never);
    const first = await request(app).post(`${base}/open`).set(MEMBER).send({ index: 0, extra: 'x' });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ attempt: view });
    expect(open).toHaveBeenLastCalledWith(player, attemptId, 0);
    const second = await request(app).post(`${base}/open`).set(MEMBER).send({ index: 100 });
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ attempt: view, stale: true });
    expect(open).toHaveBeenLastCalledWith(player, attemptId, 100);
    expect(get).not.toHaveBeenCalled();
    expect(act).not.toHaveBeenCalled();
  });

  it('POST /act: one judged step for the caller, the action passed on whole; feedback and stale pass through', async () => {
    const feedback = { accepted: true };
    act.mockResolvedValueOnce({ attempt: view, feedback } as never).mockResolvedValueOnce({ attempt: view, feedback: null, stale: true } as never);
    const first = await request(app).post(`${base}/act`).set(MEMBER).send(actBody);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ attempt: view, feedback });
    expect(act).toHaveBeenLastCalledWith(player, attemptId, actBody);
    const timeout = { index: 2, version: 0, action: { type: 'timeout' } };
    const second = await request(app).post(`${base}/act`).set(MEMBER).send(timeout);
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ attempt: view, feedback: null, stale: true });
    expect(act).toHaveBeenLastCalledWith(player, attemptId, timeout);
    expect(get).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
});
