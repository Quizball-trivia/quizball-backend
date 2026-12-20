import 'express-async-errors';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { closeServer, listenOnLoopback } from './http/loopback-server.js';
import './setup.js';

/**
 * The whole app with EVERY Season 3 flag at its default: no developer .env (config.ts would load it, and a dev .env
 * switches Season 3 on) and no SEASON3_* / REAL_MONEY_ENABLED from the shell. Only the token verifier, the account
 * lookup, the geo provider and the database are replaced; the database is a tripwire that refuses and counts every
 * query, so "no query" below is measured, not assumed.
 */
vi.hoisted(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('SEASON3_') || key === 'REAL_MONEY_ENABLED') delete process.env[key];
  }
});
vi.mock('dotenv', () => {
  const config = () => ({ parsed: {} });
  return { config, default: { config } };
});
const db = await vi.hoisted(async () => (await import('./http/db-tripwire.js')).dbTripwire());
const m = vi.hoisted(() => ({ verify: vi.fn(), geo: vi.fn(async () => 'GE') }));
vi.mock('../src/db/index.js', async (orig) => ({ ...(await orig<typeof import('../src/db/index.js')>()), sql: db.sql }));
vi.mock('../src/core/geo.js', () => ({ detectCountryFromRequest: m.geo, detectCountryFromHeaders: m.geo }));
vi.mock('../src/modules/auth/index.js', async (orig) => ({
  ...(await orig<typeof import('../src/modules/auth/index.js')>()),
  getAuthProvider: () => ({ verifyToken: m.verify }),
}));
vi.mock('../src/modules/users/user-cache.js', async (orig) => ({
  ...(await orig<typeof import('../src/modules/users/user-cache.js')>()),
  getCachedUser: vi.fn(async () => ({ country: 'GE' })),
}));
vi.mock('../src/modules/users/index.js', async (orig) => {
  const real = await orig<typeof import('../src/modules/users/index.js')>();
  return { ...real, usersService: { ...real.usersService, getOrCreateFromIdentity: vi.fn(async () => ({ id: MEMBER_ID, role: 'user', is_guest: false, country: 'GE' })) } };
});

const MEMBER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '44444444-4444-4444-8444-444444444444';
const SIGNED_IN = { Authorization: 'Bearer member' };
const GUEST_TOKEN = 'a'.repeat(64);

const { createApp } = await import('../src/app.js');
const { config } = await import('../src/core/config.js');
const { guestService } = await import('../src/modules/guest/guest.service.js');
const { storeService } = await import('../src/modules/store/store.service.js');
const premium = await import('../src/modules/store/premium.js');
const { storeRepo } = await import('../src/modules/store/store.repo.js');
const { ticketRefillService } = await import('../src/modules/store/ticket-refill.service.js');
const { RANKED_GAMES } = await import('../src/modules/rank/rank.games.js');
const game = Object.keys(RANKED_GAMES)[0]!;

type Method = 'get' | 'post' | 'put';
interface Case { method: Method; path: string; body?: object; headers?: Record<string, string>; status: number; code?: string; json?: unknown; like?: object }

/** Switched off: answered 404 before sign-in, validation or the database (signed in or not). */
const BEFORE_SIGN_IN: Case[] = [
  { method: 'get', path: '/api/v1/play/favourites', status: 404, code: 'feature_disabled' },
  { method: 'put', path: '/api/v1/play/favourites', body: { games: ['not-a-game'] }, status: 404, code: 'feature_disabled' },
  { method: 'get', path: '/api/v1/play/done-today', status: 404, code: 'feature_disabled' },
  { method: 'get', path: '/api/v1/store/crates', status: 404, code: 'feature_disabled' },
  { method: 'get', path: '/api/v1/store/crates/history', status: 404, code: 'feature_disabled' },
  { method: 'get', path: '/api/v1/store/crates/pending', status: 404, code: 'feature_disabled' },
  { method: 'post', path: '/api/v1/store/crates/kickoff/intent', body: { version: 1 }, status: 404, code: 'feature_disabled' },
  { method: 'post', path: '/api/v1/store/crates/kickoff/open', body: { requestId: randomUUID(), version: 1 }, status: 404, code: 'feature_disabled' },
  { method: 'post', path: '/api/v1/rewards/streak/freeze', body: { requestId: randomUUID() }, status: 404, json: { enabled: false } },
  { method: 'post', path: '/api/v1/rewards/streak/repair', body: { requestId: randomUUID(), lostDay: '2026-12-01' }, status: 404, json: { enabled: false } },  { method: 'get', path: '/api/v1/stickers/me', status: 404, code: 'feature_disabled' },
  { method: 'get', path: '/api/v1/stickers/me/new', status: 404, code: 'feature_disabled' },
  { method: 'post', path: '/api/v1/stickers/buy', body: { offer: 'one', requestId: randomUUID() }, status: 404, code: 'feature_disabled' },
  { method: 'post', path: `/api/v1/stickers/packs/${randomUUID()}/open`, status: 404, code: 'feature_disabled' },
  { method: 'post', path: '/api/v1/stickers/swap', body: { stickerId: 'geo-01', requestId: randomUUID() }, status: 404, code: 'feature_disabled' },
];

/** Switched off after sign-in (signed out stays 401): a disabled answer, with no database query. */
const AFTER_SIGN_IN: Case[] = [
  { method: 'get', path: '/api/v1/season-road/me', status: 200, json: { enabled: false } },
  { method: 'get', path: '/api/v1/unlocks/pending-count', status: 200, json: { enabled: false, count: 0 } },
  { method: 'post', path: '/api/v1/unlocks/claim', status: 200, like: { enabled: false, claimToken: null, events: [] } },
  { method: 'post', path: '/api/v1/unlocks/seen', body: { ids: [randomUUID()], claimToken: randomUUID() }, status: 200, json: { enabled: false, seen: 0 } },
  { method: 'get', path: '/api/v1/rewards/me', status: 200, json: { enabled: false } },
  { method: 'post', path: '/api/v1/rewards/time-zone', body: { timeZone: 'Asia/Tbilisi' }, status: 200, json: { enabled: false } },
  { method: 'get', path: '/api/v1/badges/me', status: 200, like: { enabled: false, badges: [], pins: [] } },
  { method: 'get', path: '/api/v1/badges/me/new', status: 200, json: { badges: [] } },
  { method: 'post', path: '/api/v1/badges/me/seen', body: { refs: ['grant:abc'] }, status: 403, code: 'feature_disabled' },
  { method: 'get', path: '/api/v1/profile-items/card-animations', status: 200, like: { enabled: false, owned: [], on: false } },
  { method: 'put', path: '/api/v1/profile-items/card-animations', body: { on: true }, status: 403, code: 'feature_disabled' },
  { method: 'get', path: '/api/v1/profile-items/loadout', status: 200, like: { enabled: false, badgesEnabled: false } },
  { method: 'put', path: '/api/v1/profile-items/loadout', body: { frame: null }, status: 403, code: 'feature_disabled' },
  { method: 'get', path: '/api/v1/profile-items/quote/zz_item', status: 404, code: 'NOT_FOUND' },
  { method: 'get', path: '/api/v1/profile-items/profile-settings', status: 403, code: 'feature_disabled' },
  { method: 'put', path: '/api/v1/profile-items/profile-settings', body: { statsVisibility: 'friends' }, status: 403, code: 'feature_disabled' },
  { method: 'put', path: '/api/v1/zone-match/loadout', body: { ball: null }, status: 403, code: 'feature_disabled' },
  { method: 'get', path: '/api/v1/zone-match/quote/zz_item', status: 404, code: 'NOT_FOUND' },
  { method: 'get', path: `/api/v1/users/${OTHER_ID}/badges`, status: 404, code: 'NOT_FOUND' },
  { method: 'get', path: `/api/v1/users/${OTHER_ID}/collection`, status: 403, code: 'feature_disabled' },
  { method: 'get', path: `/api/v1/users/${OTHER_ID}/play-stats`, status: 403, code: 'feature_disabled' },
  { method: 'get', path: `/api/v1/rank/users/${OTHER_ID}/games`, status: 403, code: 'feature_disabled' },
  { method: 'get', path: '/api/v1/store/real-money/offers', status: 404, code: 'NOT_FOUND' },
  { method: 'get', path: `/api/v1/daily-challenges/attempts/${randomUUID()}`, status: 404, code: 'NOT_FOUND' },
  { method: 'post', path: `/api/v1/daily-challenges/attempts/${randomUUID()}/open`, body: { index: 0 }, status: 404, code: 'NOT_FOUND' },
  { method: 'post', path: `/api/v1/daily-challenges/attempts/${randomUUID()}/act`, body: { index: 0, version: 0, action: { type: 'pick' } }, status: 404, code: 'NOT_FOUND' },
];

/**
 * Season 3 reads that are NOT switched off with their flag, by design: owned items keep working (locker), a cash
 * purchase made before the switch-off can still be polled, the rank layer's boards and standings stay readable for
 * admitted matches, and the per-category counts and public category list have no flag. They read; they never write.
 */
const READS_WHILE_OFF: Case[] = [
  { method: 'get', path: '/api/v1/zone-match/locker', status: 0 },
  { method: 'get', path: '/api/v1/zone-match/categories/me', status: 0 },
  { method: 'get', path: '/api/v1/store/real-money/purchases/cs_test_abc', status: 0 },
  { method: 'get', path: '/api/v1/rank/state', status: 0 },
  { method: 'get', path: `/api/v1/rank/games/${game}/board`, status: 0 },
  { method: 'get', path: `/api/v1/rank/games/${game}/board/me`, status: 0 },
  { method: 'get', path: `/api/v1/rank/games/${game}/me`, status: 0 },
];

describe('every Season 3 flag at its default', () => {
  let app: Server;
  const send = (c: Case, headers: Record<string, string> = {}) => {
    const req = request(app)[c.method](c.path).set({ ...headers, ...c.headers });
    return c.body ? req.send(c.body) : req;
  };
  const check = (c: Case, res: request.Response) => {
    expect(res.status, `${c.method} ${c.path}`).toBe(c.status);
    if (c.code) expect(res.body.code, `${c.method} ${c.path}`).toBe(c.code);
    if (c.json) expect(res.body, `${c.method} ${c.path}`).toEqual(c.json);
    if (c.like) expect(res.body, `${c.method} ${c.path}`).toMatchObject(c.like);
  };

  beforeAll(async () => {
    app = await listenOnLoopback(createApp());
  });
  afterAll(() => closeServer(app));
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    m.verify.mockResolvedValue({ provider: 'test', subject: 'member-sub' });
    db.reset();
  });

  it('the parsed config: every Season 3 switch is at its default (a new SEASON3_* flag must be added here)', () => {
    const season3 = Object.fromEntries(Object.entries(config).filter(([key]) => key.startsWith('SEASON3_')));
    expect(season3).toEqual({
      SEASON3_ITEMS_ENABLED: false,
      SEASON3_CRATES_ENABLED: false,
      SEASON3_ROAD_ENABLED: false,
      SEASON3_TICKETS_OFF: false,
      SEASON3_UNLOCKS_ENABLED: false,
      SEASON3_PLAY_ENABLED: false,
      SEASON3_RANKED_GAMES: [],
      SEASON3_REWARDS_ENABLED: false,
      SEASON3_PROFILE_ENABLED: false,
      SEASON3_BADGES_ENABLED: 'off',
      SEASON3_STICKERS_ENABLED: false,
      SEASON3_LEGACY_SNAPSHOT_UNTIL: '',
      SEASON3_VERIFIED_DAILIES_ENABLED: true,
    });
    expect(config.REAL_MONEY_ENABLED).toBe(false);
  });

  it.each(BEFORE_SIGN_IN.map((c) => [`${c.method.toUpperCase()} ${c.path}`, c] as const))('%s: 404 before sign-in, no query', async (_name, c) => {
    check(c, await send(c));
    check(c, await send(c, SIGNED_IN));
    expect(m.verify).not.toHaveBeenCalled();
    expect(db.calls).toEqual([]);
  });

  it.each(AFTER_SIGN_IN.map((c) => [`${c.method.toUpperCase()} ${c.path}`, c] as const))('%s: disabled for a member, 401 signed out, no query', async (_name, c) => {
    expect((await send(c)).status).toBe(401);
    check(c, await send(c, SIGNED_IN));
    expect(m.verify).toHaveBeenCalledTimes(1);
    expect(db.calls).toEqual([]);
    expect(m.geo).not.toHaveBeenCalled();
  });

  it('GET /api/v1/store/earn: the empty list, signed in or not, no query', async () => {
    for (const res of [await request(app).get('/api/v1/store/earn'), await request(app).get('/api/v1/store/earn').set(SIGNED_IN)]) {
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ items: [], granted: [] });
    }
    expect(db.calls).toEqual([]);
  });

  it('GET /api/v1/rewards/guest-tray: { enabled: false } for a guest session, no rewards query', async () => {
    vi.spyOn(guestService, 'resolve').mockResolvedValue({ id: 'guest-1', locale: 'en', linked_user_id: null } as never);
    const res = await request(app).get('/api/v1/rewards/guest-tray').set('x-guest-token', GUEST_TOKEN);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: false });
    expect(db.calls).toEqual([]);
  });

  it.each(READS_WHILE_OFF.map((c) => [`${c.method.toUpperCase()} ${c.path}`, c] as const))('%s: reads while switched off (documented), never writes', async (_name, c) => {
    await send(c, SIGNED_IN);
    expect(db.calls.length).toBeGreaterThan(0);
    expect(db.calls.join('\n')).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b|sql\.begin/i);
  });

  describe('the legacy store is unchanged', () => {
    const row = (type: string, slug: string, metadata: object, priceCents = 199) => ({
      id: randomUUID(), slug, type, name: { en: slug }, description: { en: '' }, price_cents: priceCents, currency: 'usd', metadata, is_active: true,
    });
    const legacyRows = [
      row('coin_pack', 'coin_pack_100', { coins: 100 }),
      row('coin_pack', 'coin_pack_550', { coins: 550, bonusPercent: 10 }, 499),
      row('ticket_pack', 'ticket_pack_5', { tickets: 5 }, 0),
      row('avatar', 'avatar_fox', { avatarKey: 'fox', assetUrl: '/a/fox.png' }, 0),
      row('chance_card', 'chance_fifty', { effect: 'fifty_fifty' }, 0),
    ];
    const season3Rows = [
      row('coin_pack', 's3_coin_pack', { coins: 1000, season: 3, reducedPriceCents: 299 }, 499),
      row('chest', 's3_chest', { season: 3, chestId: 'starter', coins: 500, reducedPriceCents: 199, contents: [] }, 499),
      row('cosmetic', 'zm_ball_pebble', { game: 'zone_match', slot: 'ball', itemId: 'pebble' }, 0),
    ];

    it('GET /api/v1/store/products: only the legacy products, in the legacy shape, minus ticket packs (tickets are no longer sold, owner 12-20)', async () => {
      vi.spyOn(storeRepo, 'listActiveProducts').mockResolvedValue([...legacyRows, ...season3Rows] as never);
      const res = await request(app).get('/api/v1/store/products');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        items: legacyRows.filter((r) => r.type !== 'ticket_pack').map((r) => ({ id: r.id, slug: r.slug, type: r.type, name: r.name, description: r.description, priceCents: r.price_cents, currency: r.currency, metadata: r.metadata })),
      });
      expect(db.calls).toEqual([]);
    });

    it('GET /api/v1/store/wallet: exactly { coins, tickets, ticketPurchaseCooldown } (no coinDebt, no ticketsEnabled)', async () => {
      // This wallet fixture predates the native ledger. Disabling new sales alone
      // does not imply that the account has no paid term.
      const membership = vi.spyOn(premium, 'membership').mockResolvedValueOnce(undefined);
      vi.spyOn(ticketRefillService, 'hydrateTickets').mockResolvedValue({ coins: 1200, coin_fraction_minor: null, coin_debt_minor: 0, tickets: 3 } as never);
      vi.spyOn(storeRepo, 'getTicketPackPurchaseWindow').mockResolvedValue({ ticketCount: 0, oldest_purchased_at: null });
      const res = await request(app).get('/api/v1/store/wallet').set(SIGNED_IN);
      expect(res.status).toBe(200);
      expect(membership).toHaveBeenCalledWith(MEMBER_ID);
      expect(Object.keys(res.body).sort()).toEqual(['coins', 'ticketPurchaseCooldown', 'tickets']);
      expect(res.body).toMatchObject({ coins: 1200, tickets: 3, ticketPurchaseCooldown: { canBuy: false } });
      expect(db.calls).toEqual([]);
    });

    it('POST /api/v1/store/purchase-coins: legacy validation errors; a legacy body ({ productSlug }) reaches the purchase as before', async () => {
      const buy = vi.spyOn(storeService, 'purchaseWithCoins').mockResolvedValue({ ok: true } as never);
      for (const body of [{}, { productSlug: '' }, { productSlug: 'x'.repeat(121) }]) {
        const res = await request(app).post('/api/v1/store/purchase-coins').set(SIGNED_IN).send(body);
        expect(res.status).toBe(422);
        expect(Object.keys(res.body).sort()).toEqual(['code', 'details', 'message', 'request_id']);
        expect(res.body.code).toBe('VALIDATION_ERROR');
      }
      expect(buy).not.toHaveBeenCalled();
      expect((await request(app).post('/api/v1/store/purchase-coins').send({ productSlug: 'ticket_pack_5' })).status).toBe(401);
      const res = await request(app).post('/api/v1/store/purchase-coins').set(SIGNED_IN).send({ productSlug: 'ticket_pack_5' });
      expect(res.status).toBe(200);
      expect(buy).toHaveBeenCalledWith(MEMBER_ID, 'ticket_pack_5', { requestId: undefined, maxPrice: undefined });
    });

    it('POST /api/v1/store/checkout: legacy validation errors; a legacy body reaches the checkout with no Season 3 pricing and no country lookup', async () => {
      const checkout = vi.spyOn(storeService, 'createCheckoutSession').mockResolvedValue({ url: 'https://checkout.example.test/cs_test_1' } as never);
      for (const body of [{}, { productSlug: '' }, { productSlug: 'x'.repeat(121) }]) {
        const res = await request(app).post('/api/v1/store/checkout').set(SIGNED_IN).send(body);
        expect(res.status).toBe(422);
        expect(Object.keys(res.body).sort()).toEqual(['code', 'details', 'message', 'request_id']);
        expect(res.body.code).toBe('VALIDATION_ERROR');
      }
      expect(checkout).not.toHaveBeenCalled();
      expect((await request(app).post('/api/v1/store/checkout').send({ productSlug: 'coin_pack_550' })).status).toBe(401);
      const res = await request(app).post('/api/v1/store/checkout').set(SIGNED_IN).send({ productSlug: 'coin_pack_550' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ url: 'https://checkout.example.test/cs_test_1' });
      expect(checkout).toHaveBeenCalledWith(MEMBER_ID, 'coin_pack_550', expect.objectContaining({ pricing: undefined, quoteHash: undefined, choice: null }));
      expect(m.geo).not.toHaveBeenCalled();
    });
  });
});
