import 'express-async-errors';
import type { Server } from 'node:http';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { errorHandler, requestIdMiddleware } from '../../src/http/middleware/index.js';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import '../setup.js';

const { TOKEN, who, claim } = vi.hoisted(() => ({
  TOKEN: 'cd'.repeat(32),
  who: { user: null as { id: string; is_guest: boolean } | null },
  claim: { fn: null as unknown as ReturnType<typeof import('vitest')['vi']['fn']> },
}));
claim.fn = vi.fn();
const db = await vi.hoisted(async () => (await import('../http/db-tripwire.js')).dbTripwire());
vi.mock('../../src/db/index.js', async (orig) => ({ ...(await orig<typeof import('../../src/db/index.js')>()), sql: db.sql }));
vi.mock('../../src/http/middleware/guest-http-budget.js', async (orig) => ({
  ...(await orig<typeof import('../../src/http/middleware/guest-http-budget.js')>()),
  guestHttpBudget: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}));
vi.mock('../../src/http/middleware/auth.js', async (orig) => {
  const real = await orig<typeof import('../../src/http/middleware/auth.js')>();
  const { AuthenticationError } = await import('../../src/core/errors.js');
  return {
    ...real,
    authMiddleware: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
      if (!who.user) return next(new AuthenticationError('No session'));
      req.user = who.user as express.Request['user'];
      next();
    },
  };
});
vi.mock('../../src/modules/sky-shot/sky-shot.claim.js', () => ({ claimPracticeLongshot: (...args: unknown[]) => claim.fn(...args) }));

const { guestRoutes } = await import('../../src/http/routes/guest.routes.js');
const { config } = await import('../../src/core/config.js');

const guestHttpWas = config.GUEST_HTTP_ENABLED;
const PATH = '/api/v1/guest/practice/sky-shot/claim';
const MEMBER = '11111111-1111-4111-8111-111111111111';

describe('POST /api/v1/guest/practice/sky-shot/claim', () => {
  let app: Server;
  beforeAll(async () => {
    const server = express();
    server.use(express.json());
    server.use(requestIdMiddleware);
    server.use('/api/v1/guest', guestRoutes);
    server.use(errorHandler);
    app = await listenOnLoopback(server);
  });
  afterAll(async () => {
    config.GUEST_HTTP_ENABLED = guestHttpWas;
    await closeServer(app);
  });
  beforeEach(() => {
    db.reset();
    config.GUEST_HTTP_ENABLED = true;
    who.user = { id: MEMBER, is_guest: false };
    claim.fn.mockReset();
  });

  it('hands the member and the hash of the practice token to the claim, and answers with the run it counted', async () => {
    claim.fn.mockResolvedValue('run-1');
    const res = await request(app).post(PATH).set({ 'x-guest-token': TOKEN, 'x-journey-member-id': MEMBER });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ claimed: true, ref: 'run-1' });
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(claim.fn).toHaveBeenCalledWith(MEMBER, createHash('sha256').update(TOKEN).digest('hex'));
  });

  it('nothing counted is a plain answer, not an error', async () => {
    claim.fn.mockResolvedValue(null);
    const res = await request(app).post(PATH).set({ 'x-guest-token': TOKEN, 'x-journey-member-id': MEMBER });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ claimed: false, ref: null });
  });

  it('refuses without a member session, for a guest account, for another account than the browser believes, and for a malformed token', async () => {
    who.user = null;
    expect((await request(app).post(PATH).set({ 'x-guest-token': TOKEN, 'x-journey-member-id': MEMBER })).status).toBe(401);
    who.user = { id: MEMBER, is_guest: true };
    expect((await request(app).post(PATH).set({ 'x-guest-token': TOKEN, 'x-journey-member-id': MEMBER })).status).toBe(401);
    who.user = { id: MEMBER, is_guest: false };
    expect((await request(app).post(PATH).set({ 'x-guest-token': TOKEN, 'x-journey-member-id': '22222222-2222-4222-8222-222222222222' })).status).toBe(401);
    expect((await request(app).post(PATH).set({ 'x-guest-token': TOKEN })).status).toBe(401);
    expect((await request(app).post(PATH).set({ 'x-guest-token': 'short', 'x-journey-member-id': MEMBER })).status).toBe(401);
    expect(claim.fn).not.toHaveBeenCalled();
  });

  it('is off with guest play', async () => {
    config.GUEST_HTTP_ENABLED = false;
    const res = await request(app).post(PATH).set({ 'x-guest-token': TOKEN, 'x-journey-member-id': MEMBER });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(claim.fn).not.toHaveBeenCalled();
  });
});
