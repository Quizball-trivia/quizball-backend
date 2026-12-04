import 'express-async-errors';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { errorHandler, requestIdMiddleware } from '../../src/http/middleware/index.js';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import '../setup.js';

// Token verification is faked; the real account-mismatch guard runs as in authMiddleware.
const authCalls = vi.hoisted(() => ({ n: 0 }));
vi.mock('../../src/http/middleware/auth.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/http/middleware/auth.js')>();
  const { AuthenticationError } = await import('../../src/core/errors.js');
  const fake = (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    authCalls.n += 1;
    const auth = req.headers.authorization;
    if (!auth) return next(new AuthenticationError('Missing auth token'));
    req.user = { id: 'bundle-user', role: 'user', is_guest: auth === 'Bearer guest' } as never;
    try {
      real.assertExpectedUser(req);
    } catch (error) {
      return next(error);
    }
    next();
  };
  return { ...real, authMiddleware: vi.fn(fake), optionalAuthMiddleware: vi.fn((_req, _res, next) => next()) };
});

const { storeRoutes } = await import('../../src/http/routes/store.routes.js');
const { config } = await import('../../src/core/config.js');
const { bundlesService } = await import('../../src/modules/store/bundles.service.js');
const { coinBundlesResponseSchema, coinBundlePurchaseResponseSchema } = await import('../../src/modules/store/store.schemas.js');

const wallet = { coins: 700, coinDebt: 0, tickets: 0, ticketPurchaseCooldown: { canBuy: true, nextAvailableAt: null, remainingSeconds: 0, ticketsRemainingInWindow: 10 } };
const quote = { choice: null, fullValue: 2000, missingValue: 2000, price: 1500 };
const listed = {
  bundles: [{
    slug: 'zz_bundle', bundleId: 'zz', name: { en: 'Pebble Pair' }, description: {}, listPrice: 1500, limit: null, claimed: false, checkoutOpen: false,
    lines: [{ slug: 'zz_pebble', line: 'fixed' as const, type: 'cosmetic', name: { en: 'Pebble' }, game: 'zone_match', slot: 'ball', itemId: 'zz_pebble', rarity: 'common', value: 1000, owned: false }],
    choices: null, quote,
  }],
};

describe('coin bundle routes', () => {
  let app: Server;
  const auth = { Authorization: 'Bearer member' };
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
    config.SEASON3_ITEMS_ENABLED = true;
    authCalls.n = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    config.SEASON3_ITEMS_ENABLED = false;
  });

  it('flag off: 404 feature_disabled before sign-in, the service never runs', async () => {
    config.SEASON3_ITEMS_ENABLED = false;
    const list = vi.spyOn(bundlesService, 'listBundles');
    const buy = vi.spyOn(bundlesService, 'purchase');
    for (const res of [
      await request(app).get('/api/v1/store/bundles').set(auth),
      await request(app).get('/api/v1/store/bundles'),
      await request(app).post('/api/v1/store/bundles/zz_bundle/purchase').set(auth).send({ requestId: randomUUID(), maxPrice: 1500 }),
    ]) {
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('feature_disabled');
    }
    expect(authCalls.n).toBe(0);
    expect(list).not.toHaveBeenCalled();
    expect(buy).not.toHaveBeenCalled();
  });

  it('needs a signed-in member; a guest cannot buy', async () => {
    expect((await request(app).get('/api/v1/store/bundles')).status).toBe(401);
    expect((await request(app).post('/api/v1/store/bundles/zz_bundle/purchase').send({ requestId: randomUUID(), maxPrice: 1500 })).status).toBe(401);
    const buy = vi.spyOn(bundlesService, 'purchase');
    const res = await request(app).post('/api/v1/store/bundles/zz_bundle/purchase').set({ Authorization: 'Bearer guest' }).send({ requestId: randomUUID(), maxPrice: 1500 });
    expect(res.status).toBe(403);
    expect(buy).not.toHaveBeenCalled();
  });

  it('another account signed in: 409 account_mismatch, nothing runs', async () => {
    const list = vi.spyOn(bundlesService, 'listBundles');
    const buy = vi.spyOn(bundlesService, 'purchase');
    const other = { ...auth, 'X-Expected-User': 'someone-else' };
    for (const res of [
      await request(app).get('/api/v1/store/bundles').set(other),
      await request(app).post('/api/v1/store/bundles/zz_bundle/purchase').set(other).send({ requestId: randomUUID(), maxPrice: 1500 }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('account_mismatch');
    }
    expect(list).not.toHaveBeenCalled();
    expect(buy).not.toHaveBeenCalled();
  });

  it('list: the member\'s bundles in the documented shape', async () => {
    const spy = vi.spyOn(bundlesService, 'listBundles').mockResolvedValue(listed);
    const res = await request(app).get('/api/v1/store/bundles').set({ ...auth, 'X-Expected-User': 'bundle-user' });
    expect(res.status).toBe(200);
    expect(coinBundlesResponseSchema.parse(res.body)).toEqual(listed);
    expect(spy).toHaveBeenCalledWith('bundle-user');
  });

  it('purchase: validates the body (requestId and maxPrice required) before the service', async () => {
    const spy = vi.spyOn(bundlesService, 'purchase');
    for (const body of [{}, { maxPrice: 1500 }, { requestId: 'nope', maxPrice: 1500 }, { requestId: randomUUID() }, { requestId: randomUUID(), maxPrice: 0 }, { requestId: randomUUID(), maxPrice: 1.5 }, { requestId: randomUUID(), maxPrice: 1500, choice: '' }]) {
      expect((await request(app).post('/api/v1/store/bundles/zz_bundle/purchase').set(auth).send(body)).status).toBe(422);
    }
    expect((await request(app).post(`/api/v1/store/bundles/${'x'.repeat(121)}/purchase`).set(auth).send({ requestId: randomUUID(), maxPrice: 1500 })).status).toBe(422);
    expect(spy).not.toHaveBeenCalled();
  });

  it('purchase: passes the lower-cased request id, the price shown and the pick; returns the receipt and wallet', async () => {
    const requestId = randomUUID();
    const spy = vi.spyOn(bundlesService, 'purchase').mockResolvedValue({
      wallet,
      receipt: { purchaseId: randomUUID(), requestId, productSlug: 'zz_bundle', productType: 'coin_bundle', choice: 'zz_pebble', coinsSpent: 1500, granted: { zz_pebble: 1 }, replayed: false },
    });
    const res = await request(app).post('/api/v1/store/bundles/zz_bundle/purchase').set(auth).send({ requestId: requestId.toUpperCase(), maxPrice: 1500, choice: 'zz_pebble' });
    expect(res.status).toBe(200);
    coinBundlePurchaseResponseSchema.parse(res.body);
    expect(spy).toHaveBeenCalledWith('bundle-user', 'zz_bundle', { requestId, maxPrice: 1500, choice: 'zz_pebble' });
    await request(app).post('/api/v1/store/bundles/zz_bundle/purchase').set(auth).send({ requestId, maxPrice: 1500 });
    expect(spy).toHaveBeenLastCalledWith('bundle-user', 'zz_bundle', { requestId, maxPrice: 1500, choice: null });
  });
});
