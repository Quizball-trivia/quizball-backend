import 'express-async-errors';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { MEMBER, MEMBER_ID } from '../http/fake-auth.js';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import '../setup.js';

const db = vi.hoisted(() => ({ rows: [] as Array<{ id: string; computer: boolean }>, calls: 0 }));
vi.mock('../../src/db/index.js', async (orig) => ({
  ...(await orig<typeof import('../../src/db/index.js')>()),
  sql: async () => { db.calls += 1; return db.rows; },
}));
vi.mock('../../src/http/middleware/auth.js', async (orig) => {
  const real = await orig<typeof import('../../src/http/middleware/auth.js')>();
  return { ...real, ...(await import('../http/fake-auth.js')).fakeAuth(real) };
});

const PERSON = '55555555-5555-4555-8555-555555555555';
const COMPUTER = '66666666-6666-4666-8666-666666666666';

/** The app as one server sees it with these accounts in ACCOUNT_KIND_VIEWERS. */
async function serve(viewers: string): Promise<Server> {
  vi.resetModules();
  process.env.ACCOUNT_KIND_VIEWERS = viewers;
  const { errorHandler, notFoundHandler, requestIdMiddleware } = await import('../../src/http/middleware/index.js');
  const { usersRoutes } = await import('../../src/http/routes/users.routes.js');
  const server = express();
  server.use(express.json());
  server.use(requestIdMiddleware);
  server.use('/api/v1/users', usersRoutes);
  server.use(notFoundHandler);
  server.use(errorHandler);
  return listenOnLoopback(server);
}

describe('POST /api/v1/users/kinds', () => {
  let named: Server;
  let nobody: Server;
  beforeAll(async () => {
    named = await serve(` ${MEMBER_ID.toUpperCase()} `);
    nobody = await serve('');
  });
  afterAll(async () => {
    delete process.env.ACCOUNT_KIND_VIEWERS;
    await closeServer(named);
    await closeServer(nobody);
  });
  beforeEach(() => { db.calls = 0; db.rows = []; });

  it('tells a named account who is who; an id of no account is in neither list', async () => {
    db.rows = [{ id: PERSON, computer: false }, { id: COMPUTER, computer: true }];
    const res = await request(named).post('/api/v1/users/kinds').set(MEMBER).send({ ids: [PERSON, COMPUTER, MEMBER_ID] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ people: [PERSON], computers: [COMPUTER] });
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it('is not there for anybody else: the same answer as a path that does not exist, and nothing is read', async () => {
    for (const body of [{ ids: [COMPUTER] }, { ids: 'nonsense' }, {}]) {
      const res = await request(nobody).post('/api/v1/users/kinds').set(MEMBER).send(body);
      const unknown = await request(nobody).post('/api/v1/users/kindz').set(MEMBER).send(body);
      expect(res.status).toBe(404);
      expect({ ...res.body, request_id: '' }).toEqual({ ...unknown.body, message: unknown.body.message.replace('kindz', 'kinds'), request_id: '' });
    }
    expect(db.calls).toBe(0);
  });

  it('needs a signed-in caller, and at most 200 ids', async () => {
    expect((await request(named).post('/api/v1/users/kinds').send({ ids: [PERSON] })).status).toBe(401);
    expect((await request(named).post('/api/v1/users/kinds').set(MEMBER).send({ ids: Array(201).fill(PERSON) })).status).toBe(422);
    expect(db.calls).toBe(0);
  });
});
