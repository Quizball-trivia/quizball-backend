import 'express-async-errors';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import request from 'supertest';
import express from 'express';
import { errorHandler, requestIdMiddleware } from '../../src/http/middleware/index.js';
import { GUEST_ACCOUNT, MEMBER, MEMBER_ID, OTHER_ACCOUNT } from '../http/fake-auth.js';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import '../setup.js';

vi.mock('../../src/modules/unlocks/unlocks.service.js', () => ({ claimUnlocks: vi.fn(), markUnlocksSeen: vi.fn(), pendingUnlockCount: vi.fn() }));
vi.mock('../../src/modules/badges/badges.repo.js', () => ({ badgesRepo: { recentUnseen: vi.fn(), markSeen: vi.fn() } }));
vi.mock('../../src/modules/badges/badges.flair.js', () => ({ nameCategories: vi.fn(), scopeParams: () => ({}) }));
vi.mock('../../src/modules/badges/badges.compose.js', () => ({ cabinetFor: vi.fn() }));
const feed = vi.hoisted(() => ({ on: false }));
vi.mock('../../src/modules/unlocks/unlocks.record.js', () => ({ unlockFeedActive: vi.fn(async () => feed.on) }));
vi.mock('../../src/http/middleware/auth.js', async (orig) => {
  const real = await orig<typeof import('../../src/http/middleware/auth.js')>();
  return { ...real, ...(await import('../http/fake-auth.js')).fakeAuth(real) };
});

const { unlocksRoutes } = await import('../../src/modules/unlocks/unlocks.routes.js');
const { badgesRoutes } = await import('../../src/http/routes/badges.routes.js');
const { claimUnlocks, markUnlocksSeen, pendingUnlockCount } = await import('../../src/modules/unlocks/unlocks.service.js');
const { badgesRepo } = await import('../../src/modules/badges/badges.repo.js');
const { setBadgesModeForTests } = await import('../../src/modules/badges/badges.definitions.js');

let app: Server;
beforeAll(async () => {
  const server = express();
  server.use(express.json());
  server.use(requestIdMiddleware);
  server.use('/api/v1/unlocks', unlocksRoutes);
  server.use('/api/v1/badges', badgesRoutes);
  server.use(errorHandler);
  app = await listenOnLoopback(server);
});
afterAll(() => closeServer(app));
beforeEach(() => {
  vi.clearAllMocks();
  feed.on = false;
  setBadgesModeForTests(null);
});

describe('/api/v1/unlocks', () => {
  it('GET /pending-count answers the count, uncached', async () => {
    (pendingUnlockCount as Mock).mockResolvedValue({ enabled: true, count: 2 });
    const res = await request(app).get('/api/v1/unlocks/pending-count').set(MEMBER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: true, count: 2 });
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(pendingUnlockCount).toHaveBeenCalledWith(MEMBER_ID);
  });

  it('POST /claim claims for the caller (default limit, or the asked one)', async () => {
    (claimUnlocks as Mock).mockResolvedValue({ enabled: true, events: [] });
    expect((await request(app).post('/api/v1/unlocks/claim').set(MEMBER)).status).toBe(200);
    expect(claimUnlocks).toHaveBeenLastCalledWith(MEMBER_ID, { limit: undefined });
    const res = await request(app).post('/api/v1/unlocks/claim').set(MEMBER).send({ limit: 3 });
    expect(res.body).toEqual({ enabled: true, events: [] });
    expect(claimUnlocks).toHaveBeenLastCalledWith(MEMBER_ID, { limit: 3 });
  });

  it('POST /claim refuses a bad limit or an unknown field', async () => {
    expect((await request(app).post('/api/v1/unlocks/claim').set(MEMBER).send({ limit: 0 })).status).toBe(422);
    expect((await request(app).post('/api/v1/unlocks/claim').set(MEMBER).send({ limit: 21 })).status).toBe(422);
    expect((await request(app).post('/api/v1/unlocks/claim').set(MEMBER).send({ userId: 'x' })).status).toBe(422);
    expect(claimUnlocks).not.toHaveBeenCalled();
  });

  it('POST /seen marks the given ids under the claim token; refuses a missing token, empty, non-uuid or too many ids', async () => {
    (markUnlocksSeen as Mock).mockResolvedValue({ enabled: true, seen: 1 });
    const id = randomUUID();
    const claimToken = randomUUID();
    const res = await request(app).post('/api/v1/unlocks/seen').set(MEMBER).send({ ids: [id], claimToken });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: true, seen: 1 });
    expect(markUnlocksSeen).toHaveBeenCalledWith(MEMBER_ID, [id], claimToken);
    expect((await request(app).post('/api/v1/unlocks/seen').set(MEMBER).send({ ids: [id] })).status).toBe(422);
    expect((await request(app).post('/api/v1/unlocks/seen').set(MEMBER).send({ ids: [id], claimToken: 'nope' })).status).toBe(422);
    expect((await request(app).post('/api/v1/unlocks/seen').set(MEMBER).send({ ids: [], claimToken })).status).toBe(422);
    expect((await request(app).post('/api/v1/unlocks/seen').set(MEMBER).send({ ids: ['nope'], claimToken })).status).toBe(422);
    expect((await request(app).post('/api/v1/unlocks/seen').set(MEMBER).send({ ids: Array.from({ length: 51 }, () => randomUUID()), claimToken })).status).toBe(422);
    expect(markUnlocksSeen).toHaveBeenCalledTimes(1);
  });

  it('answers disabled while switched off (the service decides)', async () => {
    (claimUnlocks as Mock).mockResolvedValue({ enabled: false, events: [] });
    (pendingUnlockCount as Mock).mockResolvedValue({ enabled: false, count: 0 });
    expect((await request(app).post('/api/v1/unlocks/claim').set(MEMBER)).body).toEqual({ enabled: false, events: [] });
    expect((await request(app).get('/api/v1/unlocks/pending-count').set(MEMBER)).body).toEqual({ enabled: false, count: 0 });
  });

  it('needs a signed-in caller; another account signed in (X-Expected-User) is 409 account_mismatch; nothing runs', async () => {
    for (const headers of [{}, OTHER_ACCOUNT]) {
      const res = [
        await request(app).get('/api/v1/unlocks/pending-count').set(headers),
        await request(app).post('/api/v1/unlocks/claim').set(headers),
        await request(app).post('/api/v1/unlocks/seen').set(headers).send({ ids: [randomUUID()], claimToken: randomUUID() }),
      ];
      expect(res.map((r) => r.status)).toEqual(headers === OTHER_ACCOUNT ? [409, 409, 409] : [401, 401, 401]);
    }
    expect(claimUnlocks).not.toHaveBeenCalled();
    expect(markUnlocksSeen).not.toHaveBeenCalled();
    expect(pendingUnlockCount).not.toHaveBeenCalled();
  });

  it('refuses a guest everywhere', async () => {
    expect((await request(app).get('/api/v1/unlocks/pending-count').set(GUEST_ACCOUNT)).status).toBe(403);
    expect((await request(app).post('/api/v1/unlocks/claim').set(GUEST_ACCOUNT)).status).toBe(403);
    expect((await request(app).post('/api/v1/unlocks/seen').set(GUEST_ACCOUNT).send({ ids: [randomUUID()], claimToken: randomUUID() })).status).toBe(403);
    expect(claimUnlocks).not.toHaveBeenCalled();
    expect(markUnlocksSeen).not.toHaveBeenCalled();
    expect(pendingUnlockCount).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/badges/me/new beside the unlock feed', () => {
  const grant = { id: '11111111-1111-4111-8111-111111111111', badge_key: 'perfect_match', scope_key: '', grade: 2, graded_at: new Date('2026-12-04T10:00:00Z') };

  it('feed off: the strip reads recent unseen grants as before', async () => {
    setBadgesModeForTests('on');
    feed.on = false;
    (badgesRepo.recentUnseen as Mock).mockResolvedValue([grant, { ...grant, id: '22222222-2222-4222-8222-222222222222', badge_key: 'road_title' }]);
    const res = await request(app).get('/api/v1/badges/me/new').set(MEMBER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ badges: [{ ref: `grant:${grant.id}`, badge: 'perfect_match', scope: '', params: {}, grade: 2, at: '2026-12-04T10:00:00.000Z' }] });
    expect(badgesRepo.recentUnseen).toHaveBeenCalledWith(MEMBER_ID, 10);
  });

  it('feed on: empty (the feed announces grades instead), the route stays', async () => {
    setBadgesModeForTests('on');
    feed.on = true;
    const res = await request(app).get('/api/v1/badges/me/new').set(MEMBER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ badges: [] });
    expect(badgesRepo.recentUnseen).not.toHaveBeenCalled();
  });

  it('badges hidden: empty either way', async () => {
    setBadgesModeForTests('shadow');
    feed.on = false;
    expect((await request(app).get('/api/v1/badges/me/new').set(MEMBER)).body).toEqual({ badges: [] });
    expect(badgesRepo.recentUnseen).not.toHaveBeenCalled();
  });
});
