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
vi.mock('../../src/modules/profile-items/profile-collection.service.js', async (orig) => {
  const real = await orig<typeof import('../../src/modules/profile-items/profile-collection.service.js')>();
  return { ...real, getProfileSettings: vi.fn(real.getProfileSettings), setProfileSettings: vi.fn(real.setProfileSettings) };
});
vi.mock('../../src/modules/profile-items/profile-items.loadout.js', async (orig) => {
  const real = await orig<typeof import('../../src/modules/profile-items/profile-items.loadout.js')>();
  return { ...real, getIdentityLoadout: vi.fn(real.getIdentityLoadout), setIdentityLoadout: vi.fn(real.setIdentityLoadout) };
});

const { profileItemsRoutes } = await import('../../src/http/routes/profile-items.routes.js');
const { config } = await import('../../src/core/config.js');
const { setBadgesModeForTests } = await import('../../src/modules/badges/badges.definitions.js');
const { profileItemsService } = await import('../../src/modules/profile-items/profile-items.service.js');
const { storeService } = await import('../../src/modules/store/store.service.js');
const { getProfileSettings, setProfileSettings } = await import('../../src/modules/profile-items/profile-collection.service.js');
const { getIdentityLoadout, setIdentityLoadout } = await import('../../src/modules/profile-items/profile-items.loadout.js');

const base = '/api/v1/profile-items';
const routes = [
  { method: 'get', path: '/card-animations' },
  { method: 'put', path: '/card-animations', body: { on: true } },
  { method: 'get', path: '/loadout' },
  { method: 'put', path: '/loadout', body: { frame: null } },
  { method: 'get', path: '/quote/pi_bundle' },
  { method: 'get', path: '/profile-settings' },
  { method: 'put', path: '/profile-settings', body: { statsVisibility: 'friends' } },
] as const;

describe('/api/v1/profile-items routes', () => {
  let app: Server;
  const call = (route: (typeof routes)[number], headers: Record<string, string> = {}) => {
    const req = route.method === 'get' ? request(app).get(base + route.path) : request(app).put(base + route.path);
    req.set(headers);
    return 'body' in route ? req.send(route.body) : req;
  };
  beforeAll(async () => {
    const server = express();
    server.use(express.json());
    server.use(requestIdMiddleware);
    server.use(base, profileItemsRoutes);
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
    config.SEASON3_ITEMS_ENABLED = true;
    config.SEASON3_PROFILE_ENABLED = true;
    setBadgesModeForTests('on');
  });

  it('every route needs a signed-in member; a guest account is refused (wallet capability)', async () => {
    for (const route of routes) expect((await call(route)).status).toBe(401);
    for (const route of routes) expect((await call(route, GUEST_ACCOUNT)).status).toBe(403);
    expect(db.calls).toEqual([]);
  });

  it('another account signed in (X-Expected-User): 409 account_mismatch on every route, nothing runs', async () => {
    for (const route of routes) {
      const res = await call(route, OTHER_ACCOUNT);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('account_mismatch');
    }
    expect(getIdentityLoadout).not.toHaveBeenCalled();
    expect(setProfileSettings).not.toHaveBeenCalled();
    expect(db.calls).toEqual([]);
  });

  it('validates the bodies and the slug before anything runs', async () => {
    const bad: Array<[string, string, unknown]> = [
      ['put', '/card-animations', {}],
      ['put', '/card-animations', { animation: 'has space' }],
      ['put', '/card-animations', { on: true, extra: 1 }],
      ['put', '/loadout', {}],
      ['put', '/loadout', { pins: ['grant:a', 'grant:b', 'grant:c', 'grant:d'] }],
      ['put', '/loadout', { frame: 'Upper' }],
      ['put', '/loadout', { title: { id: 't', ref: 'nope' } }],
      ['put', '/profile-settings', { statsVisibility: 'strangers' }],
      ['put', '/profile-settings', { other: 'everyone' }],
      ['get', `/quote/${'x'.repeat(121)}`, undefined],
    ];
    for (const [method, path, body] of bad) {
      const res = method === 'get' ? await request(app).get(base + path).set(MEMBER) : await request(app).put(base + path).set(MEMBER).send(body as object);
      expect(res.status, `${method} ${path} ${JSON.stringify(body)}`).toBe(422);
    }
    expect(setIdentityLoadout).not.toHaveBeenCalled();
    expect(setProfileSettings).not.toHaveBeenCalled();
    expect(db.calls).toEqual([]);
  });

  describe('switched off (the services decide after sign-in, before any query)', () => {
    beforeEach(() => {
      config.SEASON3_ITEMS_ENABLED = false;
      config.SEASON3_PROFILE_ENABLED = false;
      setBadgesModeForTests('off');
    });

    it('card animations and the identity loadout read as disabled; their writes are 403 feature_disabled', async () => {
      const anims = await request(app).get(`${base}/card-animations`).set(MEMBER);
      expect(anims.status).toBe(200);
      expect(anims.body).toMatchObject({ enabled: false, owned: [], on: false });
      const loadout = await request(app).get(`${base}/loadout`).set(MEMBER);
      expect(loadout.status).toBe(200);
      expect(loadout.body).toMatchObject({ enabled: false, badgesEnabled: false, pins: [] });
      for (const body of [{ on: true }, { animation: null }]) {
        const res = await request(app).put(`${base}/card-animations`).set(MEMBER).send(body);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('feature_disabled');
      }
      for (const body of [{ frame: null }, { stadium: null }, { pins: [] }, { title: null }]) {
        const res = await request(app).put(`${base}/loadout`).set(MEMBER).send(body);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('feature_disabled');
      }
      expect(db.calls).toEqual([]);
    });

    it('the item quote is 404 and the profile settings 403 feature_disabled', async () => {
      expect((await request(app).get(`${base}/quote/pi_bundle`).set(MEMBER)).status).toBe(404);
      for (const res of [
        await request(app).get(`${base}/profile-settings`).set(MEMBER),
        await request(app).put(`${base}/profile-settings`).set(MEMBER).send({ statsVisibility: 'friends' }),
      ]) {
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('feature_disabled');
      }
      expect(db.calls).toEqual([]);
    });
  });

  it('card animations: read and pick for the caller, uncached', async () => {
    const locker = { enabled: true, owned: ['spark'], default: 'none', equipped: 'spark', on: true };
    const read = vi.spyOn(profileItemsService, 'getCardAnimations').mockResolvedValue(locker);
    const pick = vi.spyOn(profileItemsService, 'setCardAnimation').mockResolvedValue(locker);
    const got = await request(app).get(`${base}/card-animations`).set({ ...MEMBER, 'X-Expected-User': MEMBER_ID });
    expect(got.status).toBe(200);
    expect(got.body).toEqual(locker);
    expect(got.headers['cache-control']).toBe('private, no-store');
    expect(read).toHaveBeenCalledWith(MEMBER_ID);
    const put = await request(app).put(`${base}/card-animations`).set(MEMBER).send({ animation: 'spark', on: true });
    expect(put.status).toBe(200);
    expect(pick).toHaveBeenCalledWith(MEMBER_ID, { animation: 'spark', on: true });
  });

  it('identity loadout: read and equip for the caller', async () => {
    const view = { enabled: true, badgesEnabled: true, frame: { equipped: null, owned: [] }, title: { equipped: null, owned: [] }, pins: [], stadium: { equipped: null, owned: [] } };
    (getIdentityLoadout as Mock).mockResolvedValueOnce(view);
    const got = await request(app).get(`${base}/loadout`).set(MEMBER);
    expect(got.status).toBe(200);
    expect(got.body).toEqual(view);
    expect(getIdentityLoadout).toHaveBeenCalledWith(MEMBER_ID);
    (setIdentityLoadout as Mock).mockResolvedValueOnce(view);
    const body = { frame: 'gold_frame', pins: ['grant:abc'], title: { id: 'captain', ref: 'event:xyz' }, stadium: null };
    const put = await request(app).put(`${base}/loadout`).set(MEMBER).send(body);
    expect(put.status).toBe(200);
    expect(setIdentityLoadout).toHaveBeenCalledWith(MEMBER_ID, body);
  });

  it('item quote: what the slug costs this account', async () => {
    const quote = { slug: 'pi_bundle', price: 750 };
    const spy = vi.spyOn(storeService, 'quoteGameItem').mockResolvedValue(quote as never);
    const res = await request(app).get(`${base}/quote/pi_bundle`).set(MEMBER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(quote);
    expect(spy).toHaveBeenCalledWith(MEMBER_ID, 'pi_bundle');
  });

  it('profile settings: read and save the caller\'s visibility', async () => {
    const settings = { collectionVisibility: 'everyone', statsVisibility: 'friends' };
    (getProfileSettings as Mock).mockResolvedValueOnce(settings);
    const got = await request(app).get(`${base}/profile-settings`).set(MEMBER);
    expect(got.status).toBe(200);
    expect(got.body).toEqual(settings);
    expect(getProfileSettings).toHaveBeenCalledWith(MEMBER_ID);
    (setProfileSettings as Mock).mockResolvedValueOnce(settings);
    const put = await request(app).put(`${base}/profile-settings`).set(MEMBER).send({ statsVisibility: 'friends' });
    expect(put.status).toBe(200);
    expect(setProfileSettings).toHaveBeenCalledWith(MEMBER_ID, { statsVisibility: 'friends' });
  });
});
