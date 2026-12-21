import 'express-async-errors';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { errorHandler, requestIdMiddleware } from '../../src/http/middleware/index.js';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import '../setup.js';

/**
 * The crate routes through the REAL auth middleware: only the token verifier, the user lookup and the geo provider
 * are replaced. Sign-in looks up the country of an account without one, so with crates off that must not happen.
 */
const m = vi.hoisted(() => ({ verify: vi.fn(), geo: vi.fn(), geoHeaders: vi.fn() }));
vi.mock('../../src/modules/auth/index.js', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/auth/index.js')>()),
  getAuthProvider: () => ({ verifyToken: m.verify }),
}));
vi.mock('../../src/modules/users/user-cache.js', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/users/user-cache.js')>()),
  getCachedUser: vi.fn(async () => null),
}));
vi.mock('../../src/modules/users/index.js', async (orig) => {
  const real = await orig<typeof import('../../src/modules/users/index.js')>();
  return { ...real, usersService: { ...real.usersService, getOrCreateFromIdentity: vi.fn(async (_identity, _country, opts) => ({
    id: 'crate-user', role: 'user', is_guest: false, country: await opts?.resolveCountry?.(),
  })) } };
});
vi.mock('../../src/core/geo.js', () => ({ detectCountryFromRequest: m.geo, detectCountryFromHeaders: m.geoHeaders }));

const { storeRoutes } = await import('../../src/http/routes/store.routes.js');
const { config } = await import('../../src/core/config.js');
const { cratesService } = await import('../../src/modules/store/crates.service.js');

describe('crate routes behind the real auth middleware', () => {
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
    m.verify.mockResolvedValue({ provider: 'test', subject: 'crate-sub' });
    m.geo.mockResolvedValue('GE');
    m.geoHeaders.mockResolvedValue('GE');
  });
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    config.SEASON3_ITEMS_ENABLED = false;
    config.SEASON3_CRATES_ENABLED = false;
  });
  const auth = { Authorization: 'Bearer token' };
  const all = () => Promise.all([
    request(app).get('/api/v1/store/crates').set(auth),
    request(app).get('/api/v1/store/crates/history').set(auth),
    request(app).post('/api/v1/store/crates/kickoff/open').set(auth).send({ requestId: randomUUID(), version: 2 }),
    request(app).post('/api/v1/store/crates/kickoff/intent').set(auth).send({ version: 2 }),
    request(app).get('/api/v1/store/crates/pending').set(auth),
  ]);

  it.each([
    ['both flags off', false, false],
    ['crates flag off', true, false],
    ['items flag off', false, true],
  ])('%s: 404 feature_disabled before sign-in; no token check, no geo lookup', async (_name, items, crates) => {
    config.SEASON3_ITEMS_ENABLED = items;
    config.SEASON3_CRATES_ENABLED = crates;
    for (const res of await all()) {
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('feature_disabled');
    }
    expect(m.verify).not.toHaveBeenCalled();
    expect(m.geo).not.toHaveBeenCalled();
    expect(m.geoHeaders).not.toHaveBeenCalled();
  });

  it('control: with crates on, sign-in does look up the country of an account without one', async () => {
    config.SEASON3_ITEMS_ENABLED = true;
    config.SEASON3_CRATES_ENABLED = true;
    vi.spyOn(cratesService, 'listHistory').mockResolvedValue({ opens: [] });
    const res = await request(app).get('/api/v1/store/crates/history').set(auth);
    expect(res.status).toBe(200);
    expect(m.verify).toHaveBeenCalledTimes(1);
    expect(m.geo).toHaveBeenCalledTimes(1);
  });
});
