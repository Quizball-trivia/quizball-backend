import 'express-async-errors';
import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import request from 'supertest';
import express, { type Express } from 'express';
import { errorHandler, requestIdMiddleware } from '../../src/http/middleware/index.js';
import '../setup.js';

const auth = vi.hoisted(() => ({ guest: false }));

vi.mock('../../src/modules/unlocks/unlocks.service.js', () => ({ claimUnlocks: vi.fn(), markUnlocksSeen: vi.fn(), pendingUnlockCount: vi.fn() }));
vi.mock('../../src/modules/badges/badges.repo.js', () => ({ badgesRepo: { recentUnseen: vi.fn(), markSeen: vi.fn() } }));
vi.mock('../../src/modules/badges/badges.flair.js', () => ({ nameCategories: vi.fn(), scopeParams: () => ({}) }));
vi.mock('../../src/modules/badges/badges.compose.js', () => ({ cabinetFor: vi.fn() }));
const feed = vi.hoisted(() => ({ on: false }));
vi.mock('../../src/modules/unlocks/unlocks.record.js', () => ({ unlockFeedActive: vi.fn(async () => feed.on) }));
vi.mock('../../src/http/middleware/auth.js', () => ({
  authMiddleware: vi.fn((req, _res, next) => {
    req.user = { id: 'unlock-user', role: 'user', is_guest: auth.guest };
    req.identity = { provider: 'test', subject: 'test-sub' };
    next();
  }),
  optionalAuthMiddleware: vi.fn((_req, _res, next) => next()),
}));

const { unlocksRoutes } = await import('../../src/modules/unlocks/unlocks.routes.js');
const { badgesRoutes } = await import('../../src/http/routes/badges.routes.js');
const { claimUnlocks, markUnlocksSeen, pendingUnlockCount } = await import('../../src/modules/unlocks/unlocks.service.js');
const { badgesRepo } = await import('../../src/modules/badges/badges.repo.js');
const { setBadgesModeForTests } = await import('../../src/modules/badges/badges.definitions.js');

let app: Express;
beforeAll(() => {
  app = express();
  app.use(express.json());
  app.use(requestIdMiddleware);
  app.use('/api/v1/unlocks', unlocksRoutes);
  app.use('/api/v1/badges', badgesRoutes);
  app.use(errorHandler);
});
beforeEach(() => {
  vi.clearAllMocks();
  auth.guest = false;
  feed.on = false;
  setBadgesModeForTests(null);
});

describe('/api/v1/unlocks', () => {
  it('GET /pending-count answers the count, uncached', async () => {
    (pendingUnlockCount as Mock).mockResolvedValue({ enabled: true, count: 2 });
    const res = await request(app).get('/api/v1/unlocks/pending-count');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: true, count: 2 });
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(pendingUnlockCount).toHaveBeenCalledWith('unlock-user');
  });

  it('POST /claim claims for the caller (default limit, or the asked one)', async () => {
    (claimUnlocks as Mock).mockResolvedValue({ enabled: true, events: [] });
    expect((await request(app).post('/api/v1/unlocks/claim')).status).toBe(200);
    expect(claimUnlocks).toHaveBeenLastCalledWith('unlock-user', { limit: undefined });
    const res = await request(app).post('/api/v1/unlocks/claim').send({ limit: 3 });
    expect(res.body).toEqual({ enabled: true, events: [] });
    expect(claimUnlocks).toHaveBeenLastCalledWith('unlock-user', { limit: 3 });
  });

  it('POST /claim refuses a bad limit or an unknown field', async () => {
    expect((await request(app).post('/api/v1/unlocks/claim').send({ limit: 0 })).status).toBe(422);
    expect((await request(app).post('/api/v1/unlocks/claim').send({ limit: 21 })).status).toBe(422);
    expect((await request(app).post('/api/v1/unlocks/claim').send({ userId: 'x' })).status).toBe(422);
    expect(claimUnlocks).not.toHaveBeenCalled();
  });

  it('POST /seen marks the given ids under the claim token; refuses a missing token, empty, non-uuid or too many ids', async () => {
    (markUnlocksSeen as Mock).mockResolvedValue({ enabled: true, seen: 1 });
    const id = randomUUID();
    const claimToken = randomUUID();
    const res = await request(app).post('/api/v1/unlocks/seen').send({ ids: [id], claimToken });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: true, seen: 1 });
    expect(markUnlocksSeen).toHaveBeenCalledWith('unlock-user', [id], claimToken);
    expect((await request(app).post('/api/v1/unlocks/seen').send({ ids: [id] })).status).toBe(422);
    expect((await request(app).post('/api/v1/unlocks/seen').send({ ids: [id], claimToken: 'nope' })).status).toBe(422);
    expect((await request(app).post('/api/v1/unlocks/seen').send({ ids: [], claimToken })).status).toBe(422);
    expect((await request(app).post('/api/v1/unlocks/seen').send({ ids: ['nope'], claimToken })).status).toBe(422);
    expect((await request(app).post('/api/v1/unlocks/seen').send({ ids: Array.from({ length: 51 }, () => randomUUID()), claimToken })).status).toBe(422);
    expect(markUnlocksSeen).toHaveBeenCalledTimes(1);
  });

  it('answers disabled while switched off (the service decides)', async () => {
    (claimUnlocks as Mock).mockResolvedValue({ enabled: false, events: [] });
    (pendingUnlockCount as Mock).mockResolvedValue({ enabled: false, count: 0 });
    expect((await request(app).post('/api/v1/unlocks/claim')).body).toEqual({ enabled: false, events: [] });
    expect((await request(app).get('/api/v1/unlocks/pending-count')).body).toEqual({ enabled: false, count: 0 });
  });

  it('refuses a guest everywhere', async () => {
    auth.guest = true;
    expect((await request(app).get('/api/v1/unlocks/pending-count')).status).toBe(403);
    expect((await request(app).post('/api/v1/unlocks/claim')).status).toBe(403);
    expect((await request(app).post('/api/v1/unlocks/seen').send({ ids: [randomUUID()], claimToken: randomUUID() })).status).toBe(403);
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
    const res = await request(app).get('/api/v1/badges/me/new');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ badges: [{ ref: `grant:${grant.id}`, badge: 'perfect_match', scope: '', params: {}, grade: 2, at: '2026-12-04T10:00:00.000Z' }] });
    expect(badgesRepo.recentUnseen).toHaveBeenCalledWith('unlock-user', 10);
  });

  it('feed on: empty (the feed announces grades instead), the route stays', async () => {
    setBadgesModeForTests('on');
    feed.on = true;
    const res = await request(app).get('/api/v1/badges/me/new');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ badges: [] });
    expect(badgesRepo.recentUnseen).not.toHaveBeenCalled();
  });

  it('badges hidden: empty either way', async () => {
    setBadgesModeForTests('shadow');
    feed.on = false;
    expect((await request(app).get('/api/v1/badges/me/new')).body).toEqual({ badges: [] });
    expect(badgesRepo.recentUnseen).not.toHaveBeenCalled();
  });
});
