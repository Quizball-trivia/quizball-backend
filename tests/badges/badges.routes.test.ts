import 'express-async-errors';
import type { Server } from 'node:http';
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
vi.mock('../../src/modules/badges/badges.compose.js', async (orig) => {
  const real = await orig<typeof import('../../src/modules/badges/badges.compose.js')>();
  return { ...real, cabinetFor: vi.fn(real.cabinetFor) };
});
vi.mock('../../src/modules/unlocks/unlocks.record.js', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/unlocks/unlocks.record.js')>()),
  unlockFeedActive: vi.fn(async () => false),
}));

const { badgesRoutes } = await import('../../src/http/routes/badges.routes.js');
const { setBadgesModeForTests } = await import('../../src/modules/badges/badges.definitions.js');
const { cabinetFor } = await import('../../src/modules/badges/badges.compose.js');
const { badgesRepo } = await import('../../src/modules/badges/badges.repo.js');
const { unlockFeedActive } = await import('../../src/modules/unlocks/unlocks.record.js');

const base = '/api/v1/badges';
const ref = 'grant:11111111-1111-4111-8111-111111111111';

describe('/api/v1/badges routes', () => {
  let app: Server;
  beforeAll(async () => {
    const server = express();
    server.use(express.json());
    server.use(requestIdMiddleware);
    server.use(base, badgesRoutes);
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
    setBadgesModeForTests('on');
  });

  const all = (headers: Record<string, string> = {}) => Promise.all([
    request(app).get(`${base}/me`).set(headers),
    request(app).get(`${base}/me/new`).set(headers),
    request(app).post(`${base}/me/seen`).set(headers).send({ refs: [ref] }),
  ]);

  it('every route needs a signed-in member; a guest account is refused (wallet capability)', async () => {
    expect((await all()).map((r) => r.status)).toEqual([401, 401, 401]);
    expect((await all(GUEST_ACCOUNT)).map((r) => r.status)).toEqual([403, 403, 403]);
    expect(cabinetFor).not.toHaveBeenCalled();
    expect(db.calls).toEqual([]);
  });

  it('another account signed in (X-Expected-User): 409 account_mismatch on every route, nothing runs', async () => {
    const res = await all(OTHER_ACCOUNT);
    expect(res.map((r) => r.status)).toEqual([409, 409, 409]);
    expect(res.every((r) => r.body.code === 'account_mismatch')).toBe(true);
    expect(cabinetFor).not.toHaveBeenCalled();
    expect(db.calls).toEqual([]);
  });

  it('POST /me/seen validates the refs before anything runs', async () => {
    const seen = vi.spyOn(badgesRepo, 'markSeen');
    for (const body of [{}, { refs: [] }, { refs: ['nope'] }, { refs: ['other:abc'] }, { refs: Array.from({ length: 101 }, () => ref) }, { refs: [ref], extra: 1 }]) {
      expect((await request(app).post(`${base}/me/seen`).set(MEMBER).send(body)).status).toBe(422);
    }
    expect(seen).not.toHaveBeenCalled();
  });

  it('switched off (SEASON3_BADGES_ENABLED off or shadow): an empty disabled cabinet, no new badges, seen is 403 — no query', async () => {
    for (const mode of ['off', 'shadow'] as const) {
      setBadgesModeForTests(mode);
      const [cabinet, fresh, seen] = await all(MEMBER);
      expect(cabinet.status).toBe(200);
      expect(cabinet.body).toMatchObject({ enabled: false, badges: [], pins: [] });
      expect(fresh.status).toBe(200);
      expect(fresh.body).toEqual({ badges: [] });
      expect(seen.status).toBe(403);
      expect(seen.body.code).toBe('feature_disabled');
    }
    expect(unlockFeedActive).not.toHaveBeenCalled();
    expect(db.calls).toEqual([]);
  });

  it('GET /me: the caller\'s cabinet, uncached', async () => {
    const cabinet = { enabled: true, badges: [], coming: [], tier: { grade: 1, count: 3, next: null }, streak: { current: 2, best: 5 }, almostThere: [], titles: { owned: [], locked: [] }, pins: [] };
    (cabinetFor as Mock).mockResolvedValueOnce(cabinet);
    const res = await request(app).get(`${base}/me`).set({ ...MEMBER, 'X-Expected-User': MEMBER_ID });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(cabinet);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(cabinetFor).toHaveBeenCalledWith(MEMBER_ID);
  });

  it('GET /me/new: recent unseen grants (titles hidden)', async () => {
    const grant = { id: '11111111-1111-4111-8111-111111111111', badge_key: 'perfect_match', scope_key: '', grade: 1, graded_at: new Date('2026-12-04T10:00:00Z') };
    const recent = vi.spyOn(badgesRepo, 'recentUnseen').mockResolvedValue([grant, { ...grant, id: '22222222-2222-4222-8222-222222222222', badge_key: 'professor' }] as never);
    const res = await request(app).get(`${base}/me/new`).set(MEMBER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ badges: [{ ref, badge: 'perfect_match', scope: '', params: {}, grade: 1, at: '2026-12-04T10:00:00.000Z' }] });
    expect(recent).toHaveBeenCalledWith(MEMBER_ID, 10);
  });

  it('POST /me/seen marks the refs for the caller (204)', async () => {
    const seen = vi.spyOn(badgesRepo, 'markSeen').mockResolvedValue(undefined as never);
    const res = await request(app).post(`${base}/me/seen`).set(MEMBER).send({ refs: [ref, 'legacy:first_win'] });
    expect(res.status).toBe(204);
    expect(seen).toHaveBeenCalledWith(MEMBER_ID, [ref, 'legacy:first_win']);
  });
});
