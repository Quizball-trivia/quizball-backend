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
const geo = vi.hoisted(() => ({ fromRequest: vi.fn(async () => 'GE'), fromHeaders: vi.fn(async () => 'GE') }));
vi.mock('../../src/db/index.js', async (orig) => ({ ...(await orig<typeof import('../../src/db/index.js')>()), sql: db.sql }));
vi.mock('../../src/core/geo.js', () => ({ detectCountryFromRequest: geo.fromRequest, detectCountryFromHeaders: geo.fromHeaders }));
vi.mock('../../src/modules/items/items.earn.js', async (orig) => {
  const real = await orig<typeof import('../../src/modules/items/items.earn.js')>();
  return { ...real, listEarnItems: vi.fn(real.listEarnItems) };
});
vi.mock('../../src/http/middleware/auth.js', async (orig) => {
  const real = await orig<typeof import('../../src/http/middleware/auth.js')>();
  return { ...real, ...(await import('../http/fake-auth.js')).fakeAuth(real) };
});

const { storeRoutes } = await import('../../src/http/routes/store.routes.js');
const { config } = await import('../../src/core/config.js');
const { realMoneyService } = await import('../../src/modules/store/real-money.service.js');
const { storeService } = await import('../../src/modules/store/store.service.js');
const { listEarnItems } = await import('../../src/modules/items/items.earn.js');

const sessionId = 'cs_test_a1B2c3';
const wallet = { coins: 100, tickets: 5, ticketPurchaseCooldown: { canBuy: false, nextAvailableAt: null, remainingSeconds: 0, ticketsRemainingInWindow: 0 }, ticketsEnabled: false };

/** The Season 3 store reads: earned items, cash offers, a cash purchase's status. */
describe('/api/v1/store Season 3 reads (earn, real-money)', () => {
  let app: Server;
  beforeAll(async () => {
    const server = express();
    server.use(express.json());
    server.use(requestIdMiddleware);
    server.use('/api/v1/store', storeRoutes);
    server.use(errorHandler);
    app = await listenOnLoopback(server);
  });
  afterAll(() => closeServer(app));
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    db.reset();
    config.SEASON3_ITEMS_ENABLED = true;
    config.REAL_MONEY_ENABLED = true;
  });

  it('the cash reads need a signed-in member; /earn is public', async () => {
    expect((await request(app).get('/api/v1/store/real-money/offers')).status).toBe(401);
    expect((await request(app).get(`/api/v1/store/real-money/purchases/${sessionId}`)).status).toBe(401);
    config.SEASON3_ITEMS_ENABLED = false;
    expect((await request(app).get('/api/v1/store/earn')).status).toBe(200);
    expect(db.calls).toEqual([]);
  });

  it('another account signed in (X-Expected-User): 409 account_mismatch on the cash reads, nothing runs; /earn falls back to signed-out', async () => {
    const offers = vi.spyOn(realMoneyService, 'listOffers');
    const status = vi.spyOn(realMoneyService, 'getPurchaseStatus');
    for (const path of ['/api/v1/store/real-money/offers', `/api/v1/store/real-money/purchases/${sessionId}`]) {
      const res = await request(app).get(path).set(OTHER_ACCOUNT);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('account_mismatch');
    }
    expect(offers).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    expect(geo.fromRequest).not.toHaveBeenCalled();
    config.SEASON3_ITEMS_ENABLED = false;
    expect((await request(app).get('/api/v1/store/earn').set(OTHER_ACCOUNT)).body).toEqual({ items: [], granted: [] });
  });

  it('validates the tier and the Checkout session id before anything runs', async () => {
    const offers = vi.spyOn(realMoneyService, 'listOffers');
    const status = vi.spyOn(realMoneyService, 'getPurchaseStatus');
    expect((await request(app).get('/api/v1/store/real-money/offers?tier=reduced').set(MEMBER)).status).toBe(422);
    for (const id of ['pi_123', 'cs_', 'cs_bad-dash', `cs_${'a'.repeat(251)}`]) {
      expect((await request(app).get(`/api/v1/store/real-money/purchases/${id}`).set(MEMBER)).status, id).toBe(422);
    }
    expect(offers).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
  });

  describe('switched off', () => {
    it('/earn (SEASON3_ITEMS_ENABLED off): an empty list, signed in or not, with no query', async () => {
      config.SEASON3_ITEMS_ENABLED = false;
      for (const res of [await request(app).get('/api/v1/store/earn'), await request(app).get('/api/v1/store/earn').set(MEMBER)]) {
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ items: [], granted: [] });
      }
      expect(db.calls).toEqual([]);
    });

    it('offers (items off: 404; cash off: 403 feature_disabled) are refused before the country lookup or any query', async () => {
      config.SEASON3_ITEMS_ENABLED = false;
      expect((await request(app).get('/api/v1/store/real-money/offers').set(MEMBER)).status).toBe(404);
      config.SEASON3_ITEMS_ENABLED = true;
      config.REAL_MONEY_ENABLED = false;
      const off = await request(app).get('/api/v1/store/real-money/offers').set(MEMBER);
      expect(off.status).toBe(403);
      expect(off.body.code).toBe('feature_disabled');
      // The country lookup can call the third-party geo provider with the caller's address.
      expect(geo.fromRequest).not.toHaveBeenCalled();
      expect(db.calls).toEqual([]);
    });
  });

  it('GET /earn: the caller\'s earn progress when signed in, the public list otherwise (a bad session reads as signed out)', async () => {
    const listed = { items: [], granted: ['zz_badge_frame'] };
    (listEarnItems as Mock).mockResolvedValue(listed);
    const res = await request(app).get('/api/v1/store/earn').set(MEMBER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(listed);
    expect(listEarnItems).toHaveBeenLastCalledWith(MEMBER_ID);
    await request(app).get('/api/v1/store/earn');
    expect(listEarnItems).toHaveBeenLastCalledWith(null);
    await request(app).get('/api/v1/store/earn').set({ Authorization: 'Bearer expired' });
    expect(listEarnItems).toHaveBeenLastCalledWith(null);
  });

  it('GET /real-money/offers: the offers in the caller\'s price tier (CF-IPCountry first)', async () => {
    const listed = { tier: 'reduced', offers: [] };
    const spy = vi.spyOn(realMoneyService, 'listOffers').mockResolvedValue(listed as never);
    const res = await request(app).get('/api/v1/store/real-money/offers').set({ ...MEMBER, 'X-Expected-User': MEMBER_ID, 'CF-IPCountry': 'ge' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(listed);
    expect(spy).toHaveBeenCalledWith(MEMBER_ID, { country: 'GE', standard: false });
    await request(app).get('/api/v1/store/real-money/offers?tier=standard').set(MEMBER);
    expect(spy).toHaveBeenLastCalledWith(MEMBER_ID, { country: 'GE', standard: true });
  });

  it('GET /real-money/purchases/:sessionId: the caller\'s purchase with the wallet', async () => {
    const purchase = { status: 'fulfilled', productSlug: 'zz_pack', productType: 'coin_pack', quote: null, result: null };
    const status = vi.spyOn(realMoneyService, 'getPurchaseStatus').mockResolvedValue(purchase as never);
    vi.spyOn(storeService, 'getWallet').mockResolvedValue(wallet as never);
    const res = await request(app).get(`/api/v1/store/real-money/purchases/${sessionId}`).set(MEMBER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...purchase, wallet });
    expect(status).toHaveBeenCalledWith(MEMBER_ID, sessionId);
  });

  it('POST /checkout (Season 3 cash: pass, packs, chests): priced by country only while items are on; the S3 fields validated', async () => {
    const checkout = vi.spyOn(storeService, 'createCheckoutSession').mockResolvedValue({ url: 'https://checkout.example.test/cs_test_1' } as never);
    const quoteHash = 'a'.repeat(64);
    const res = await request(app).post('/api/v1/store/checkout').set({ ...MEMBER, 'CF-IPCountry': 'GE' }).send({ productSlug: 'zz_pass', quoteHash, tier: 'standard', choice: 'zz_ball', locale: 'en' });
    expect(res.status).toBe(200);
    expect(checkout).toHaveBeenCalledWith(MEMBER_ID, 'zz_pass', expect.objectContaining({ quoteHash, choice: 'zz_ball', locale: 'en', pricing: { country: 'GE', standard: true } }));
    for (const body of [{ productSlug: 'zz_pass', quoteHash: 'short' }, { productSlug: 'zz_pass', tier: 'reduced' }, { productSlug: 'zz_pass', choice: '' }, { productSlug: 'zz_pass', locale: 'xx' }]) {
      expect((await request(app).post('/api/v1/store/checkout').set(MEMBER).send(body)).status).toBe(422);
    }
    expect((await request(app).post('/api/v1/store/checkout').set(OTHER_ACCOUNT).send({ productSlug: 'zz_pass' })).status).toBe(409);
    expect(checkout).toHaveBeenCalledTimes(1);
    config.SEASON3_ITEMS_ENABLED = false;
    await request(app).post('/api/v1/store/checkout').set(MEMBER).send({ productSlug: 'coin_pack_550' });
    // The legacy checkout makes no country lookup.
    expect(checkout).toHaveBeenLastCalledWith(MEMBER_ID, 'coin_pack_550', expect.objectContaining({ pricing: undefined, choice: null }));
    expect(geo.fromRequest).not.toHaveBeenCalled();
  });
});
