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
vi.mock('../../src/http/middleware/auth.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/http/middleware/auth.js')>();
  const { AuthenticationError } = await import('../../src/core/errors.js');
  const fake = (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    const auth = req.headers.authorization;
    if (!auth) return next(new AuthenticationError('Missing auth token'));
    req.user = { id: 'crate-user', role: 'user', is_guest: auth === 'Bearer guest' } as never;
    try {
      real.assertExpectedUser(req);
    } catch (error) {
      return next(error);
    }
    next();
  };
  return { ...real, authMiddleware: vi.fn(fake), optionalAuthMiddleware: vi.fn((_req, _res, next) => next()) };
});

const geo = vi.hoisted(() => ({ calls: [] as Array<{ headers: unknown; ip: unknown }> }));
vi.mock('../../src/core/geo.js', () => ({
  detectCountryFromHeaders: vi.fn(async (headers: unknown, ip: string | null) => {
    geo.calls.push({ headers, ip });
    return ip === '198.51.100.7' ? 'be' : null;
  }),
  detectCountryFromRequest: vi.fn(async () => null),
}));

const { storeRoutes } = await import('../../src/http/routes/store.routes.js');
const { config } = await import('../../src/core/config.js');
const { cratesService, crateRequestCountry } = await import('../../src/modules/store/crates.service.js');
const { cratesListResponseSchema, crateHistoryResponseSchema, openCrateResponseSchema, crateIntentResponseSchema, cratePendingResponseSchema } = await import('../../src/modules/store/store.schemas.js');

const prize = { key: 'p:zz_pebble', kind: 'item' as const, slot: 'ball' as const, part: 'ball', itemId: 'zz_pebble', name: { en: 'Pebble' }, rarity: 'common' as const, earnedOnly: false as const, acquire: 'buy' as const, owned: true, chance: 0 };
const wallet = { coins: 700, coinDebt: 0, tickets: 5, ticketPurchaseCooldown: { canBuy: false, nextAvailableAt: null, remainingSeconds: 0, ticketsRemainingInWindow: 0 }, ticketsEnabled: false };

describe('crate routes', () => {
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
    config.SEASON3_ITEMS_ENABLED = true;
    config.SEASON3_CRATES_ENABLED = true;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    config.SEASON3_ITEMS_ENABLED = false;
    config.SEASON3_CRATES_ENABLED = false;
  });
  const auth = { Authorization: 'Bearer member' };

  it('every crate route needs a signed-in member', async () => {
    expect((await request(app).get('/api/v1/store/crates')).status).toBe(401);
    expect((await request(app).get('/api/v1/store/crates/history')).status).toBe(401);
    expect((await request(app).post('/api/v1/store/crates/kickoff/open').send({ requestId: randomUUID(), version: 2 })).status).toBe(401);
    expect((await request(app).post('/api/v1/store/crates/kickoff/intent').send({ version: 2 })).status).toBe(401);
    expect((await request(app).get('/api/v1/store/crates/pending')).status).toBe(401);
  });

  it('a guest cannot open (wallet capability)', async () => {
    const spy = vi.spyOn(cratesService, 'openCrate');
    const res = await request(app).post('/api/v1/store/crates/kickoff/open').set({ Authorization: 'Bearer guest' }).send({ requestId: randomUUID(), version: 2 });
    expect(res.status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
    const intentSpy = vi.spyOn(cratesService, 'createIntent');
    expect((await request(app).post('/api/v1/store/crates/kickoff/intent').set({ Authorization: 'Bearer guest' }).send({ version: 2 })).status).toBe(403);
    expect(intentSpy).not.toHaveBeenCalled();
  });

  it('intent: validates the body; returns the server\'s requestId; pending lists them', async () => {
    const requestId = randomUUID();
    const spy = vi.spyOn(cratesService, 'createIntent').mockResolvedValue({ requestId, crateId: 'kickoff', version: 2, created: false });
    for (const body of [{}, { version: 0 }, { version: '2' }]) expect((await request(app).post('/api/v1/store/crates/kickoff/intent').set(auth).send(body)).status).toBe(422);
    expect(spy).not.toHaveBeenCalled();
    const res = await request(app).post('/api/v1/store/crates/kickoff/intent').set(auth).send({ version: 2 });
    expect(res.status).toBe(200);
    expect(crateIntentResponseSchema.parse(res.body).requestId).toBe(requestId);
    expect(spy).toHaveBeenCalledWith('crate-user', 'kickoff', { version: 2, requestCountry: expect.any(Function) });
    vi.spyOn(cratesService, 'listPending').mockResolvedValue({ pending: [{ requestId, crateId: 'kickoff', version: 2, createdAt: new Date().toISOString() }] });
    const pending = await request(app).get('/api/v1/store/crates/pending').set(auth);
    expect(pending.status).toBe(200);
    cratePendingResponseSchema.parse(pending.body);
  });

  it('validates the open body and the history limit', async () => {
    const spy = vi.spyOn(cratesService, 'openCrate');
    for (const body of [{}, { requestId: 'nope', version: 2 }, { requestId: randomUUID() }, { requestId: randomUUID(), version: 0 }, { requestId: randomUUID(), version: '2' }]) {
      const res = await request(app).post('/api/v1/store/crates/kickoff/open').set(auth).send(body);
      expect(res.status).toBe(422);
    }
    expect((await request(app).post(`/api/v1/store/crates/${'x'.repeat(41)}/open`).set(auth).send({ requestId: randomUUID(), version: 2 })).status).toBe(422);
    for (const limit of ['0', '51', 'abc']) expect((await request(app).get(`/api/v1/store/crates/history?limit=${limit}`).set(auth)).status).toBe(422);
    expect(spy).not.toHaveBeenCalled();
  });

  it('flags off: list, open, intent, pending and history are 404 feature_disabled before sign-in, with no geo lookup', async () => {
    config.SEASON3_CRATES_ENABLED = false;
    geo.calls.length = 0;
    for (const res of [
      await request(app).get('/api/v1/store/crates').set(auth),
      await request(app).get('/api/v1/store/crates/history').set(auth),
      await request(app).post('/api/v1/store/crates/kickoff/open').set(auth).send({ requestId: randomUUID(), version: 2 }),
      await request(app).post('/api/v1/store/crates/kickoff/intent').set(auth).send({ version: 2 }),
      await request(app).get('/api/v1/store/crates/pending').set(auth),
    ]) {
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('feature_disabled');
    }
    expect(geo.calls).toHaveLength(0);
  });

  it('list: passes the trusted request country (not a CF-IPCountry header) to the service', async () => {
    const spy = vi.spyOn(cratesService, 'listCrates').mockResolvedValue({ blocked: false, crates: [] });
    const res = await request(app).get('/api/v1/store/crates').set({ ...auth, 'CF-IPCountry': 'BE' });
    expect(res.status).toBe(200);
    cratesListResponseSchema.parse(res.body);
    const ctx = spy.mock.calls[0]![1];
    // Locally the trusted address is the loopback peer, which has no country; resolved only when the service asks.
    expect(await ctx.requestCountry()).toBeNull();
  });

  it('open: happy path returns the receipt and wallet', async () => {
    const requestId = randomUUID();
    const spy = vi.spyOn(cratesService, 'openCrate').mockResolvedValue({
      wallet, receipt: { requestId, crateId: 'kickoff', version: 2, prize, duplicate: false, coinsSpent: 300, coinsBack: 0, coinsToDebt: 0, replayed: false },
    });
    const res = await request(app).post('/api/v1/store/crates/kickoff/open').set(auth).send({ requestId: requestId.toUpperCase(), version: 2 });
    expect(res.status).toBe(200);
    openCrateResponseSchema.parse(res.body);
    expect(spy).toHaveBeenCalledWith('crate-user', 'kickoff', { requestId, version: 2, requestCountry: expect.any(Function) });
  });

  it('X-Expected-User naming another account: 409 account_mismatch before any handler', async () => {
    const spy = vi.spyOn(cratesService, 'openCrate');
    const res = await request(app).post('/api/v1/store/crates/kickoff/open').set({ ...auth, 'X-Expected-User': 'someone-else' }).send({ requestId: randomUUID(), version: 2 });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('account_mismatch');
    expect(spy).not.toHaveBeenCalled();
    const intentSpy = vi.spyOn(cratesService, 'createIntent');
    const intentRes = await request(app).post('/api/v1/store/crates/kickoff/intent').set({ ...auth, 'X-Expected-User': 'someone-else' }).send({ version: 2 });
    expect(intentRes.body.code).toBe('account_mismatch');
    expect(intentSpy).not.toHaveBeenCalled();
  });

  it('history: default limit 20, max 50', async () => {
    const spy = vi.spyOn(cratesService, 'listHistory').mockResolvedValue({
      opens: [{ requestId: randomUUID(), crateId: 'kickoff', version: 2, prize, duplicate: true, coinsSpent: 300, coinsBack: 50, coinsToDebt: 50, openedAt: new Date().toISOString() }],
    });
    const res = await request(app).get('/api/v1/store/crates/history').set(auth);
    expect(res.status).toBe(200);
    crateHistoryResponseSchema.parse(res.body);
    expect(spy).toHaveBeenLastCalledWith('crate-user', 20);
    expect((await request(app).get('/api/v1/store/crates/history?limit=50').set(auth)).status).toBe(200);
    expect(spy).toHaveBeenLastCalledWith('crate-user', 50);
  });
});

describe('trusted request country', () => {
  beforeEach(() => {
    geo.calls.length = 0;
  });
  afterEach(() => {
    config.NODE_ENV = 'local';
    geo.calls.length = 0;
  });
  const req = (headers: Record<string, string>, peer = '10.0.0.2') => ({ headers, socket: { remoteAddress: peer } }) as never;

  it('outside local: only Railway\'s X-Real-IP address is looked up; CF-IPCountry and X-Forwarded-For are ignored', async () => {
    config.NODE_ENV = 'prod';
    expect(await crateRequestCountry(req({ 'x-real-ip': '198.51.100.7', 'cf-ipcountry': 'GE', 'x-forwarded-for': '203.0.113.9' }))).toBe('BE');
    expect(geo.calls).toEqual([{ headers: {}, ip: '198.51.100.7' }]);
    // Cached per address: no second lookup.
    expect(await crateRequestCountry(req({ 'x-real-ip': '198.51.100.7' }))).toBe('BE');
    expect(geo.calls).toHaveLength(1);
  });

  it('outside local without X-Real-IP: unknown, no lookup (a spoofed CF-IPCountry does not count)', async () => {
    config.NODE_ENV = 'prod';
    expect(await crateRequestCountry(req({ 'cf-ipcountry': 'GE' }))).toBeNull();
    expect(geo.calls).toHaveLength(0);
  });
});
