import 'express-async-errors';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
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
vi.mock('../../src/modules/profile-items/profile-collection.service.js', async (orig) => {
  const real = await orig<typeof import('../../src/modules/profile-items/profile-collection.service.js')>();
  return { ...real, collectionFor: vi.fn(real.collectionFor), playStatsResponse: vi.fn(real.playStatsResponse), cabinetHiddenFrom: vi.fn(real.cabinetHiddenFrom) };
});
vi.mock('../../src/modules/badges/badges.compose.js', async (orig) => {
  const real = await orig<typeof import('../../src/modules/badges/badges.compose.js')>();
  return { ...real, publicBadgesFor: vi.fn(real.publicBadgesFor) };
});

const { usersRoutes } = await import('../../src/http/routes/users.routes.js');
const { config } = await import('../../src/core/config.js');
const { setBadgesModeForTests } = await import('../../src/modules/badges/badges.definitions.js');
const { collectionFor, playStatsResponse, cabinetHiddenFrom } = await import('../../src/modules/profile-items/profile-collection.service.js');
const { publicBadgesFor } = await import('../../src/modules/badges/badges.compose.js');
const { usersService } = await import('../../src/modules/users/users.service.js');
const { usersRepo } = await import('../../src/modules/users/users.repo.js');

const target = '44444444-4444-4444-8444-444444444444';
const base = `/api/v1/users/${target}`;

/** The Season 3 player reads on /users (badges, Collection, play stats). */
describe('/api/v1/users/:userId Season 3 reads', () => {
  let app: Server;
  beforeAll(async () => {
    const server = express();
    server.use(express.json());
    server.use(requestIdMiddleware);
    server.use('/api/v1/users', usersRoutes);
    server.use(errorHandler);
    app = await listenOnLoopback(server);
  });
  afterAll(async () => {
    setBadgesModeForTests(null);
    await closeServer(app);
  });
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    db.reset();
    config.SEASON3_PROFILE_ENABLED = true;
    setBadgesModeForTests('on');
  });

  const all = (headers: Record<string, string> = {}, id = target) => Promise.all([
    request(app).get(`/api/v1/users/${id}/badges`).set(headers),
    request(app).get(`/api/v1/users/${id}/collection`).set(headers),
    request(app).get(`/api/v1/users/${id}/play-stats`).set(headers),
  ]);

  it('need a signed-in caller', async () => {
    expect((await all()).map((r) => r.status)).toEqual([401, 401, 401]);
    expect(db.calls).toEqual([]);
  });

  it('another account signed in (X-Expected-User): 409 account_mismatch, nothing runs', async () => {
    const res = await all(OTHER_ACCOUNT);
    expect(res.map((r) => r.status)).toEqual([409, 409, 409]);
    expect(res.every((r) => r.body.code === 'account_mismatch')).toBe(true);
    expect(db.calls).toEqual([]);
  });

  it('validate the id and the Collection query before anything runs', async () => {
    expect((await all(MEMBER, 'not-a-uuid')).map((r) => r.status)).toEqual([422, 422, 422]);
    for (const q of ['slot=hat', 'filter=new', 'scope=mine', 'limit=61', 'offset=-1']) {
      expect((await request(app).get(`${base}/collection?${q}`).set(MEMBER)).status).toBe(422);
    }
    expect(collectionFor).not.toHaveBeenCalled();
    expect(db.calls).toEqual([]);
  });

  it('switched off (SEASON3_PROFILE_ENABLED): Collection and play stats are 403 feature_disabled with no query', async () => {
    config.SEASON3_PROFILE_ENABLED = false;
    for (const res of [await request(app).get(`${base}/collection`).set(MEMBER), await request(app).get(`${base}/play-stats`).set(MEMBER)]) {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('feature_disabled');
    }
    expect(db.calls).toEqual([]);
  });

  it('switched off (SEASON3_BADGES_ENABLED): /badges does not exist (404, no query); shadow answers the empty list with no query', async () => {
    setBadgesModeForTests('off');
    const off = await request(app).get(`${base}/badges`).set(MEMBER);
    expect(off.status).toBe(404);
    setBadgesModeForTests('shadow');
    const shadow = await request(app).get(`${base}/badges`).set(MEMBER);
    expect(shadow.status).toBe(200);
    expect(shadow.body).toEqual({ badges: [], tier: { grade: 0, count: 0 } });
    expect(db.calls).toEqual([]);
  });

  it('GET /badges: the player\'s earned badges; a Collection hidden from the caller keeps only the pins', async () => {
    vi.spyOn(usersService, 'assertPublicUserVisible').mockResolvedValue(undefined as never);
    vi.spyOn(usersRepo, 'getById').mockResolvedValue({ id: target, is_banned: false, is_ai: false } as never);
    const all = { badges: [{ ref: 'grant:a1', badge: 'perfect_match', family: 'feats', grade: 1, params: {} }, { ref: 'grant:b2', badge: 'veteran', family: 'feats', grade: 2, params: {} }], tier: { grade: 1, count: 2 } };
    (publicBadgesFor as Mock).mockResolvedValue(all);
    (cabinetHiddenFrom as Mock).mockResolvedValueOnce(null);
    const shown = await request(app).get(`${base}/badges`).set({ ...MEMBER, 'X-Expected-User': MEMBER_ID });
    expect(shown.status).toBe(200);
    expect(shown.body).toEqual(all);
    expect(cabinetHiddenFrom).toHaveBeenCalledWith(MEMBER_ID, target);
    (cabinetHiddenFrom as Mock).mockResolvedValueOnce({ pins: ['grant:b2'] });
    const hidden = await request(app).get(`${base}/badges`).set(MEMBER);
    expect(hidden.body).toEqual({ badges: [all.badges[1]], tier: { grade: 0, count: 0 } });
  });

  it('GET /collection and /play-stats: read as the caller with the parsed query, never cached', async () => {
    (collectionFor as Mock).mockResolvedValueOnce({ visible: true, items: [] });
    const collection = await request(app).get(`${base}/collection?slot=frame&filter=rare&scope=owned&limit=12`).set(MEMBER);
    expect(collection.status).toBe(200);
    expect(collection.body).toEqual({ visible: true, items: [] });
    expect(collection.headers['cache-control']).toBe('private, no-store');
    expect(collectionFor).toHaveBeenCalledWith(MEMBER_ID, target, { slot: 'frame', filter: 'rare', scope: 'owned', offset: 0, limit: 12 });
    (playStatsResponse as Mock).mockResolvedValueOnce({ visible: true, games: [] });
    const stats = await request(app).get(`${base}/play-stats`).set(MEMBER);
    expect(stats.status).toBe(200);
    expect(stats.headers['cache-control']).toBe('private, no-store');
    expect(playStatsResponse).toHaveBeenCalledWith(MEMBER_ID, target);
  });
});
