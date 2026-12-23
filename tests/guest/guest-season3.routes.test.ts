import 'express-async-errors';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import request from 'supertest';
import express from 'express';
import { errorHandler, requestIdMiddleware } from '../../src/http/middleware/index.js';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import '../setup.js';

// A real guest token is 64 hex characters (the route's shape check runs before the guest lookup).
const { GUEST_TOKEN, guestAuth } = vi.hoisted(() => ({ GUEST_TOKEN: 'ab'.repeat(32), guestAuth: { n: 0 } }));
const db = await vi.hoisted(async () => (await import('../http/db-tripwire.js')).dbTripwire());
vi.mock('../../src/db/index.js', async (orig) => ({ ...(await orig<typeof import('../../src/db/index.js')>()), sql: db.sql }));
// Budgets need Redis; this test is about routing, so they pass through (the guest-play switch stays real).
vi.mock('../../src/http/middleware/guest-http-budget.js', async (orig) => ({
  ...(await orig<typeof import('../../src/http/middleware/guest-http-budget.js')>()),
  guestHttpBudget: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}));
vi.mock('../../src/modules/guest/guest.middleware.js', async (orig) => {
  const real = await orig<typeof import('../../src/modules/guest/guest.middleware.js')>();
  const { AuthenticationError } = await import('../../src/core/errors.js');
  return {
    ...real,
    guestAuthMiddleware: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
      guestAuth.n += 1;
      if (req.headers['x-guest-token'] !== GUEST_TOKEN) return next(new AuthenticationError('Invalid guest session'));
      req.guest = { id: 'guest-1', locale: 'en', linkedUserId: null } as express.Request['guest'];
      next();
    },
  };
});

const { guestRoutes } = await import('../../src/http/routes/guest.routes.js');
const { config } = await import('../../src/core/config.js');
const { zoneCategoryCatalog } = await import('../../src/modules/room/games/zone-match/zone-match.categories.js');
const { rankService } = await import('../../src/modules/rank/rank.service.js');
const { setRankLayerKnownForTests } = await import('../../src/modules/rank/rank.db.js');
const { dailyChallengeAttempts } = await import('../../src/modules/daily-challenges/verified/attempt.service.js');
const { setRewardsEnabledForTests } = await import('../../src/modules/rewards/rewards.service.js');

const guestHttpWas = config.GUEST_HTTP_ENABLED;
const verifiedWas = config.SEASON3_VERIFIED_DAILIES_ENABLED;
const GUEST = { 'x-guest-token': GUEST_TOKEN };
const attemptId = randomUUID();
const attempt = `/api/v1/guest/daily-challenges/attempts/${attemptId}`;
const player = { kind: 'guest', guestId: 'guest-1' };
const openBody = { index: 0 };
const actBody = { index: 0, version: 1, action: { type: 'pick', slot: 1 } };
const view = { id: attemptId, challengeType: 'statSniper', version: 2, state: 'playing', itemCount: 3, index: 0, score: 0 };
const catalog = {
  categories: [{ id: 'zz-pebbles', name: { en: 'Pebbles' }, imageUrl: null, icon: null, questions: 40, accuracy: 55 }],
  ready: true,
  choosable: false,
};
const progress = { games: [{ game: 'tenable', placed: false, placement: { played: 1, needed: 3 } }], coins: 400 };

describe('/api/v1/guest Season 3 routes', () => {
  let app: Server;
  let categories: MockInstance<typeof zoneCategoryCatalog.get>;
  let guestProgress: MockInstance<typeof rankService.guestProgress>;
  let declineGuestProgress: MockInstance<typeof rankService.declineGuestProgress>;
  let get: MockInstance<typeof dailyChallengeAttempts.get>;
  let open: MockInstance<typeof dailyChallengeAttempts.open>;
  let act: MockInstance<typeof dailyChallengeAttempts.act>;
  beforeAll(async () => {
    const server = express();
    server.use(express.json());
    server.use(requestIdMiddleware);
    server.use('/api/v1/guest', guestRoutes);
    server.use(errorHandler);
    app = await listenOnLoopback(server);
  });
  afterAll(async () => {
    config.GUEST_HTTP_ENABLED = guestHttpWas;
    config.SEASON3_VERIFIED_DAILIES_ENABLED = verifiedWas;
    setRewardsEnabledForTests(null);
    setRankLayerKnownForTests(false);
    await closeServer(app);
  });
  beforeEach(() => {
    db.reset();
    guestAuth.n = 0;
    config.GUEST_HTTP_ENABLED = true;
    config.SEASON3_VERIFIED_DAILIES_ENABLED = true;
    setRewardsEnabledForTests(true);
    setRankLayerKnownForTests(false);
    categories = vi.spyOn(zoneCategoryCatalog, 'get');
    guestProgress = vi.spyOn(rankService, 'guestProgress');
    declineGuestProgress = vi.spyOn(rankService, 'declineGuestProgress');
    get = vi.spyOn(dailyChallengeAttempts, 'get');
    open = vi.spyOn(dailyChallengeAttempts, 'open');
    act = vi.spyOn(dailyChallengeAttempts, 'act');
  });
  afterEach(() => vi.restoreAllMocks());

  const tokenRoutes = (headers: Record<string, string> = {}) => [
    request(app).get('/api/v1/guest/rank-progress').set(headers),
    request(app).post('/api/v1/guest/rank-progress/skip').set(headers),
    request(app).get(attempt).set(headers),
    request(app).post(`${attempt}/open`).set(headers).send(openBody),
    request(app).post(`${attempt}/act`).set(headers).send(actBody),
  ];
  const noRankCalls = () => {
    expect(guestProgress).not.toHaveBeenCalled();
    expect(declineGuestProgress).not.toHaveBeenCalled();
  };
  const noAttemptCalls = () => {
    for (const fn of [get, open, act]) expect(fn).not.toHaveBeenCalled();
  };

  it('advertises only playable friend duels to members and guests, including when none are enabled', async () => {
    const saved = config.DUEL_GAMES_ENABLED;
    config.GUEST_HTTP_ENABLED = false;
    try {
      config.DUEL_GAMES_ENABLED = ['pistas', 'unknown', 'pistas', 'minuto'];
      const res = await request(app).get('/api/v1/guest/mobile').expect(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.body.enabledDuels).toEqual(['pistas', 'minuto']);
      config.DUEL_GAMES_ENABLED = [];
      const disabled = await request(app).get('/api/v1/guest/mobile').expect(200);
      expect(disabled.body.enabledDuels).toEqual([]);
      expect(guestAuth.n).toBe(0);
    } finally {
      config.DUEL_GAMES_ENABLED = saved;
    }
  });

  it.each([
    [false, true, true, 'closed'],
    [true, false, true, 'closed'],
    [true, true, false, 'rejoin'],
    [true, true, true, 'open'],
  ] as const)('reports guest room access for HTTP %s, reconnect %s, provisioning %s', async (http, reconnect, provision, access) => {
    const previous = [config.GUEST_LOBBIES_RECONNECT_ENABLED, config.GUEST_LOBBIES_PROVISIONING_ENABLED];
    try {
      config.GUEST_HTTP_ENABLED = http;
      config.GUEST_LOBBIES_RECONNECT_ENABLED = reconnect;
      config.GUEST_LOBBIES_PROVISIONING_ENABLED = provision;
      const res = await request(app).get('/api/v1/guest/mobile').expect(200);
      expect(res.body.guestRooms).toBe(access);
    } finally {
      [config.GUEST_LOBBIES_RECONNECT_ENABLED, config.GUEST_LOBBIES_PROVISIONING_ENABLED] = previous;
    }
  });

  describe('GET /zone-match/categories', () => {
    it('is public: no guest token, served from the shared copy for five minutes', async () => {
      categories.mockResolvedValue(catalog);
      const res = await request(app).get('/api/v1/guest/zone-match/categories');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(catalog);
      expect(res.headers['cache-control']).toBe('public, max-age=300');
      expect(categories).toHaveBeenCalledOnce();
      expect(guestAuth.n).toBe(0);
    });

    it('is not behind the guest-play switch (members use it too)', async () => {
      config.GUEST_HTTP_ENABLED = false;
      categories.mockResolvedValue(catalog);
      const res = await request(app).get('/api/v1/guest/zone-match/categories');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(catalog);
    });

    it('has no Season 3 switch: the real catalog reads the question pool (the tripwire sees it)', async () => {
      categories.mockRestore();
      expect((await request(app).get('/api/v1/guest/zone-match/categories')).status).toBe(500);
      expect(db.calls.length).toBeGreaterThan(0);
    });
  });

  it('guest play switched off (GUEST_HTTP_ENABLED): 503 on every guest-token route before the token is read, nothing runs', async () => {
    config.GUEST_HTTP_ENABLED = false;
    for (const pending of [...tokenRoutes(GUEST), ...tokenRoutes()]) {
      const res = await pending;
      expect(res.status).toBe(503);
    }
    expect(guestAuth.n).toBe(0);
    noRankCalls();
    noAttemptCalls();
    expect(db.calls).toEqual([]);
  });

  it('needs a guest session: no, malformed or unknown token is 401 before validation or any service runs', async () => {
    for (const headers of [{}, { 'x-guest-token': 'guest-token' }, { 'x-guest-token': 'AB'.repeat(32) }, { 'x-guest-token': 'cd'.repeat(32) }] as Array<Record<string, string>>) {
      for (const pending of tokenRoutes(headers)) expect((await pending).status).toBe(401);
      expect((await request(app).get('/api/v1/guest/daily-challenges/attempts/not-a-uuid').set(headers)).status).toBe(401);
      expect((await request(app).post(`${attempt}/act`).set(headers).send({})).status).toBe(401);
    }
    noRankCalls();
    noAttemptCalls();
    expect(db.calls).toEqual([]);
  });

  describe('GET /rank-progress', () => {
    it('answers the guest session\'s progress, uncached', async () => {
      guestProgress.mockResolvedValueOnce(progress);
      const res = await request(app).get('/api/v1/guest/rank-progress').set(GUEST);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(progress);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(guestProgress).toHaveBeenCalledOnce();
      expect(guestProgress).toHaveBeenCalledWith('guest-1');
      expect(declineGuestProgress).not.toHaveBeenCalled();
    });

    it('answers a JSON null when there is nothing to bring', async () => {
      guestProgress.mockResolvedValueOnce(null);
      const res = await request(app).get('/api/v1/guest/rank-progress').set(GUEST);
      expect(res.status).toBe(200);
      expect(res.text).toBe('null');
      expect(res.headers['cache-control']).toBe('private, no-store');
    });

    it('rank layer not in this database: 200 null after one catalog probe, no guest lookup', async () => {
      guestProgress.mockRestore();
      const res = await request(app).get('/api/v1/guest/rank-progress').set(GUEST);
      expect(res.status).toBe(200);
      expect(res.text).toBe('null');
      expect(db.calls).toHaveLength(1);
      expect(db.calls[0]).toContain('to_regclass');
    });
  });

  describe('POST /rank-progress/skip', () => {
    it('closes this session\'s guest record and answers 204 with no body', async () => {
      declineGuestProgress.mockResolvedValueOnce(undefined);
      const res = await request(app).post('/api/v1/guest/rank-progress/skip').set(GUEST);
      expect(res.status).toBe(204);
      expect(res.text).toBe('');
      expect(declineGuestProgress).toHaveBeenCalledOnce();
      expect(declineGuestProgress).toHaveBeenCalledWith('guest-1');
      expect(guestProgress).not.toHaveBeenCalled();
    });

    it('rank layer not in this database: 204 after one catalog probe, nothing declined', async () => {
      declineGuestProgress.mockRestore();
      const res = await request(app).post('/api/v1/guest/rank-progress/skip').set(GUEST);
      expect(res.status).toBe(204);
      expect(db.calls).toHaveLength(1);
      expect(db.calls[0]).toContain('to_regclass');
    });
  });

  describe('daily attempts', () => {
    it('validates the attempt id before the service runs', async () => {
      for (const id of ['not-a-uuid', '123', `${attemptId}x`]) {
        const path = `/api/v1/guest/daily-challenges/attempts/${id}`;
        expect((await request(app).get(path).set(GUEST)).status).toBe(422);
        expect((await request(app).post(`${path}/open`).set(GUEST).send(openBody)).status).toBe(422);
        expect((await request(app).post(`${path}/act`).set(GUEST).send(actBody)).status).toBe(422);
      }
      noAttemptCalls();
    });

    it('POST /open validates the body (an item index 0 to 100) before the service runs', async () => {
      for (const body of [{}, { index: -1 }, { index: 101 }, { index: 1.5 }, { index: '0' }, { index: null }]) {
        const res = await request(app).post(`${attempt}/open`).set(GUEST).send(body);
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('VALIDATION_ERROR');
      }
      noAttemptCalls();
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
        const res = await request(app).post(`${attempt}/act`).set(GUEST).send(body);
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('VALIDATION_ERROR');
      }
      noAttemptCalls();
    });

    it('GET /attempts/:attemptId: the attempt as it stands, for the guest session', async () => {
      get.mockResolvedValue({ attempt: view } as never);
      const res = await request(app).get(attempt).set(GUEST);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ attempt: view });
      expect(get).toHaveBeenCalledOnce();
      expect(get).toHaveBeenCalledWith(player, attemptId);
      expect(open).not.toHaveBeenCalled();
      expect(act).not.toHaveBeenCalled();
    });

    it('POST /open: opens the asked item for the guest session; extra body fields are dropped; a stale answer passes through', async () => {
      open.mockResolvedValueOnce({ attempt: view } as never).mockResolvedValueOnce({ attempt: view, stale: true } as never);
      const first = await request(app).post(`${attempt}/open`).set(GUEST).send({ index: 0, extra: 'x' });
      expect(first.status).toBe(200);
      expect(first.body).toEqual({ attempt: view });
      expect(open).toHaveBeenLastCalledWith(player, attemptId, 0);
      const second = await request(app).post(`${attempt}/open`).set(GUEST).send({ index: 100 });
      expect(second.status).toBe(200);
      expect(second.body).toEqual({ attempt: view, stale: true });
      expect(open).toHaveBeenLastCalledWith(player, attemptId, 100);
      expect(get).not.toHaveBeenCalled();
      expect(act).not.toHaveBeenCalled();
    });

    it('POST /act: one judged step for the guest session, the action passed on whole; feedback and stale pass through', async () => {
      const feedback = { accepted: true };
      act.mockResolvedValueOnce({ attempt: view, feedback } as never).mockResolvedValueOnce({ attempt: view, feedback: null, stale: true } as never);
      const first = await request(app).post(`${attempt}/act`).set(GUEST).send(actBody);
      expect(first.status).toBe(200);
      expect(first.body).toEqual({ attempt: view, feedback });
      expect(act).toHaveBeenLastCalledWith(player, attemptId, actBody);
      const timeout = { index: 2, version: 0, action: { type: 'timeout' } };
      const second = await request(app).post(`${attempt}/act`).set(GUEST).send(timeout);
      expect(second.status).toBe(200);
      expect(second.body).toEqual({ attempt: view, feedback: null, stale: true });
      expect(act).toHaveBeenLastCalledWith(player, attemptId, timeout);
      expect(get).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    });

    describe.each([
      ['SEASON3_REWARDS_ENABLED off', () => setRewardsEnabledForTests(false)],
      ['SEASON3_VERIFIED_DAILIES_ENABLED off', () => { config.SEASON3_VERIFIED_DAILIES_ENABLED = false; }],
    ])('switched off (%s)', (_name, switchOff) => {
      beforeEach(switchOff);

      it('a guest session with a valid request gets 404 NOT_FOUND from the controller, no service call, no database query', async () => {
        for (const res of [
          await request(app).get(attempt).set(GUEST),
          await request(app).post(`${attempt}/open`).set(GUEST).send(openBody),
          await request(app).post(`${attempt}/act`).set(GUEST).send(actBody),
        ]) {
          expect(res.status).toBe(404);
          expect(res.body.code).toBe('NOT_FOUND');
        }
        expect(guestAuth.n).toBe(3);
        noAttemptCalls();
        expect(db.calls).toEqual([]);
      });

      it('the guest token and validation still come first: 401 without a session, 422 for a bad request', async () => {
        expect((await request(app).get(attempt)).status).toBe(401);
        expect((await request(app).get('/api/v1/guest/daily-challenges/attempts/not-a-uuid').set(GUEST)).status).toBe(422);
        expect((await request(app).post(`${attempt}/open`).set(GUEST).send({})).status).toBe(422);
        expect((await request(app).post(`${attempt}/act`).set(GUEST).send({ index: 0 })).status).toBe(422);
        noAttemptCalls();
        expect(db.calls).toEqual([]);
      });
    });

    it('control: switched on, the real service does query (the tripwire sees it)', async () => {
      get.mockRestore();
      expect((await request(app).get(attempt).set(GUEST)).status).toBe(500);
      expect(db.calls.length).toBeGreaterThan(0);
    });
  });
});
