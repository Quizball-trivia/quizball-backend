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

const { stickersRoutes } = await import('../../src/http/routes/stickers.routes.js');
const { stickersService, setStickersEnabledForTests } = await import('../../src/modules/stickers/stickers.service.js');

const base = '/api/v1/stickers';
const id = '44444444-4444-4444-8444-444444444444';

describe('/api/v1/stickers routes', () => {
  let app: Server;
  beforeAll(async () => {
    const server = express();
    server.use(express.json());
    server.use(requestIdMiddleware);
    server.use(base, stickersRoutes);
    server.use(errorHandler);
    app = await listenOnLoopback(server);
  });
  afterAll(async () => {
    setStickersEnabledForTests(null);
    await closeServer(app);
  });
  beforeEach(() => {
    vi.restoreAllMocks();
    db.reset();
    setStickersEnabledForTests(true);
  });

  const all = (headers: Record<string, string> = {}) => Promise.all([
    request(app).get(`${base}/me`).set(headers),
    request(app).get(`${base}/me/new`).set(headers),
    request(app).post(`${base}/me/seen`).set(headers).send({ ids: [id] }),
    request(app).post(`${base}/packs/${id}/open`).set(headers),
    request(app).post(`${base}/buy`).set(headers).send({ offer: 'one', requestId: id }),
    request(app).post(`${base}/swap`).set(headers).send({ stickerId: 'geo-01', requestId: id }),
  ]);

  it('switched off: every route is 404 feature_disabled, even before sign-in, and nothing runs', async () => {
    setStickersEnabledForTests(false);
    for (const headers of [{}, MEMBER]) {
      const res = await all(headers);
      expect(res.map((r) => r.status)).toEqual([404, 404, 404, 404, 404, 404]);
      expect(res.every((r) => r.body.code === 'feature_disabled')).toBe(true);
    }
    expect(db.calls).toEqual([]);
  });

  it('every route needs a signed-in member; a guest account and another account are refused', async () => {
    expect((await all()).map((r) => r.status)).toEqual([401, 401, 401, 401, 401, 401]);
    expect((await all(GUEST_ACCOUNT)).map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403]);
    expect((await all(OTHER_ACCOUNT)).map((r) => r.status)).toEqual([409, 409, 409, 409, 409, 409]);
    expect(db.calls).toEqual([]);
  });

  it('validates input before anything runs', async () => {
    const buy = vi.spyOn(stickersService, 'buy');
    const swap = vi.spyOn(stickersService, 'swap');
    const open = vi.spyOn(stickersService, 'openPack');
    const seen = vi.spyOn(stickersService, 'markSeen');
    for (const body of [{}, { offer: 'ten', requestId: id }, { offer: 'one' }, { offer: 'one', requestId: 'x' }, { offer: 'one', requestId: id, coins: 1 }]) {
      expect((await request(app).post(`${base}/buy`).set(MEMBER).send(body)).status).toBe(422);
    }
    for (const body of [{}, { stickerId: '', requestId: id }, { stickerId: 'x'.repeat(65), requestId: id }, { stickerId: 'geo-01' }]) {
      expect((await request(app).post(`${base}/swap`).set(MEMBER).send(body)).status).toBe(422);
    }
    expect((await request(app).post(`${base}/packs/not-a-uuid/open`).set(MEMBER)).status).toBe(422);
    for (const body of [{}, { ids: [] }, { ids: ['x'] }, { ids: Array.from({ length: 51 }, () => id) }]) {
      expect((await request(app).post(`${base}/me/seen`).set(MEMBER).send(body)).status).toBe(422);
    }
    expect([buy, swap, open, seen].every((fn) => fn.mock.calls.length === 0)).toBe(true);
  });

  it('hands the caller and the validated input to the service', async () => {
    const album = vi.spyOn(stickersService, 'album').mockResolvedValue({ album: 3 } as never);
    const buy = vi.spyOn(stickersService, 'buy').mockResolvedValue({ packs: [], replayed: false } as never);
    const swap = vi.spyOn(stickersService, 'swap').mockResolvedValue({ spent: {} } as never);
    const open = vi.spyOn(stickersService, 'openPack').mockResolvedValue({ stickers: [] } as never);
    const seen = vi.spyOn(stickersService, 'markSeen').mockResolvedValue();

    const me = await request(app).get(`${base}/me`).set(MEMBER);
    expect(me.status).toBe(200);
    expect(me.headers['cache-control']).toBe('private, no-store');
    expect(album).toHaveBeenCalledWith(MEMBER_ID);

    expect((await request(app).post(`${base}/buy`).set(MEMBER).send({ offer: 'three', requestId: id })).status).toBe(200);
    expect(buy).toHaveBeenCalledWith(MEMBER_ID, 'three', expect.objectContaining({ requestId: id }));
    expect((await request(app).post(`${base}/swap`).set(MEMBER).send({ stickerId: 'geo-01', requestId: id })).status).toBe(200);
    expect(swap).toHaveBeenCalledWith(MEMBER_ID, 'geo-01', id);
    expect((await request(app).post(`${base}/packs/${id}/open`).set(MEMBER)).status).toBe(200);
    expect(open).toHaveBeenCalledWith(MEMBER_ID, id);
    expect((await request(app).post(`${base}/me/seen`).set(MEMBER).send({ ids: [id] })).status).toBe(204);
    expect(seen).toHaveBeenCalledWith(MEMBER_ID, [id]);
  });
});
