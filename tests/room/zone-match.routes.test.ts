import 'express-async-errors';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

const { zoneMatchRoutes } = await import('../../src/http/routes/zone-match.routes.js');
const { config } = await import('../../src/core/config.js');
const { zoneItemsService } = await import('../../src/modules/zone-items/zone-items.service.js');
const { categoryStatsRepo } = await import('../../src/modules/room/room.category-stats.js');
const { storeService } = await import('../../src/modules/store/store.service.js');

const base = '/api/v1/zone-match';
const locker = { enabled: true, helplines: {}, cosmetics: {}, equipped: { celebration: null, ball: null, tifo: null }, starterGiftGranted: false };

describe('/api/v1/zone-match (Season 3 Quiz Match items) routes', () => {
  let app: Server;
  beforeAll(async () => {
    const server = express();
    server.use(express.json());
    server.use(requestIdMiddleware);
    server.use(base, zoneMatchRoutes);
    server.use(errorHandler);
    app = await listenOnLoopback(server);
  });
  afterAll(() => closeServer(app));
  beforeEach(() => {
    vi.restoreAllMocks();
    db.reset();
    config.SEASON3_ITEMS_ENABLED = true;
  });

  const all = (headers: Record<string, string> = {}) => Promise.all([
    request(app).get(`${base}/categories/me`).set(headers),
    request(app).get(`${base}/locker`).set(headers),
    request(app).put(`${base}/loadout`).set(headers).send({ ball: null }),
    request(app).get(`${base}/quote/zm_bundle`).set(headers),
  ]);

  it('every route needs a signed-in member; a guest account is refused where items are involved', async () => {
    expect((await all()).map((r) => r.status)).toEqual([401, 401, 401, 401]);
    const stats = vi.spyOn(categoryStatsRepo, 'forUser').mockResolvedValue({});
    // Category counts are the caller's own play record (no capability); the items need the wallet capability.
    expect((await all(GUEST_ACCOUNT)).map((r) => r.status)).toEqual([200, 403, 403, 403]);
    expect(stats).toHaveBeenCalledTimes(1);
    expect(db.calls).toEqual([]);
  });

  it('another account signed in (X-Expected-User): 409 account_mismatch on every route, nothing runs', async () => {
    const stats = vi.spyOn(categoryStatsRepo, 'forUser');
    const res = await all(OTHER_ACCOUNT);
    expect(res.map((r) => r.status)).toEqual([409, 409, 409, 409]);
    expect(res.every((r) => r.body.code === 'account_mismatch')).toBe(true);
    expect(stats).not.toHaveBeenCalled();
    expect(db.calls).toEqual([]);
  });

  it('validates the loadout body and the slug before anything runs', async () => {
    const set = vi.spyOn(zoneItemsService, 'setLoadout');
    for (const body of [{}, { hat: 'x' }, { ball: 'has space' }, { tifo: 'x'.repeat(65) }]) {
      expect((await request(app).put(`${base}/loadout`).set(MEMBER).send(body)).status).toBe(422);
    }
    expect((await request(app).get(`${base}/quote/${'x'.repeat(121)}`).set(MEMBER)).status).toBe(422);
    expect(set).not.toHaveBeenCalled();
    expect(db.calls).toEqual([]);
  });

  it('switched off (SEASON3_ITEMS_ENABLED): equip is 403 feature_disabled and the quote 404, with no query', async () => {
    config.SEASON3_ITEMS_ENABLED = false;
    const put = await request(app).put(`${base}/loadout`).set(MEMBER).send({ ball: null });
    expect(put.status).toBe(403);
    expect(put.body.code).toBe('feature_disabled');
    expect((await request(app).get(`${base}/quote/zm_bundle`).set(MEMBER)).status).toBe(404);
    expect(db.calls).toEqual([]);
  });

  it('switched off: the locker still reads what the member owns (owned items keep working), marked disabled, with no starter gift', async () => {
    config.SEASON3_ITEMS_ENABLED = false;
    const gift = vi.spyOn(zoneItemsService, 'grantStarterGiftIfDue');
    const res = await request(app).get(`${base}/locker`).set(MEMBER);
    // The owned-items read hits the tripwire: proof it reads (and does not short-circuit) while switched off.
    expect(res.status).toBe(500);
    expect(await gift.mock.results[0]?.value).toBe(false);
    expect(db.calls.length).toBeGreaterThan(0);
    expect(db.calls.join(' ')).not.toMatch(/INSERT/i);
  });

  it('happy paths: counts, locker, equip and quote for the caller, uncached', async () => {
    const stats = vi.spyOn(categoryStatsRepo, 'forUser').mockResolvedValue({ cat1: { answered: 4, correct: 3 } });
    const get = vi.spyOn(zoneItemsService, 'getLocker').mockResolvedValue(locker as never);
    const set = vi.spyOn(zoneItemsService, 'setLoadout').mockResolvedValue(locker as never);
    const quote = vi.spyOn(storeService, 'quoteGameItem').mockResolvedValue({ price: 900 } as never);
    const [counts, gotLocker, equip, priced] = await all({ ...MEMBER, 'X-Expected-User': MEMBER_ID });
    expect([counts.status, gotLocker.status, equip.status, priced.status]).toEqual([200, 200, 200, 200]);
    expect(counts.body).toEqual({ cat1: { answered: 4, correct: 3 } });
    expect(stats).toHaveBeenCalledWith(MEMBER_ID, 'zone_match');
    expect(gotLocker.body).toEqual(locker);
    expect(get).toHaveBeenCalledWith(MEMBER_ID);
    expect(set).toHaveBeenCalledWith(MEMBER_ID, { ball: null });
    expect(quote).toHaveBeenCalledWith(MEMBER_ID, 'zm_bundle');
    expect(priced.body).toEqual({ price: 900 });
    for (const res of [counts, gotLocker, equip, priced]) expect(res.headers['cache-control']).toBe('private, no-store');
  });
});
