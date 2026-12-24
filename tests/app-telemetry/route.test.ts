import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import request from 'supertest';
import '../setup.js';

const store = vi.hoisted(() => ({ calls: [] as unknown[][], error: null as Error | null }));
vi.mock('../../src/modules/app-telemetry/app-telemetry.store.js', () => ({
  TelemetryWriteTimeout: class extends Error {},
  storeBatches: async (batches: unknown[]) => {
    store.calls.push(batches);
    if (store.error) throw store.error;
  },
}));

const auth = vi.hoisted(() => ({ verify: vi.fn(async (token: string) => {
  if (!token.endsWith('.good')) throw new Error('bad token');
  return { provider: 'supabase', subject: 'zorb', claims: {} };
}) }));
vi.mock('../../src/modules/auth/supabase-auth-provider.js', () => ({ getAuthProvider: () => ({ verifyToken: auth.verify }) }));
const users = vi.hoisted(() => ({ getOrCreateFromIdentity: vi.fn() }));
vi.mock('../../src/modules/users/index.js', async (original) => ({ ...await original<object>(), usersService: users }));

import { createApp } from '../../src/app.js';
import { config } from '../../src/core/config.js';
import { MAX_PER_INSTALL_PER_MINUTE } from '../../src/http/routes/app-telemetry.routes.js';
import { __test, flushAppTelemetry } from '../../src/modules/app-telemetry/app-telemetry.queue.js';
import { __test as budget, MAX_BYTES_PER_IP_PER_MINUTE, PROBLEM_COST, spendBudget } from '../../src/modules/app-telemetry/app-telemetry.budget.js';
import { bucketIp } from '../../src/core/ip-bucket.js';
import { batch, phone, problem } from './fixtures.js';

let app: Server;
const post = (body: unknown, headers: Record<string, string> = {}) => request(app).post('/api/v1/app/telemetry').set(headers).send(body as object);

// One server for the file: supertest would open a port per request.
beforeAll(() => new Promise<void>((resolve) => { app = createServer(createApp()).listen(0, '127.0.0.1', resolve); }));
afterAll(() => { app.close(); });
/** Only the clock stands still, at the start of a minute; the timers of HTTP go on. */
const freeze = () => vi.useFakeTimers({ toFake: ['Date'], now: Math.ceil(Date.now() / 60_000) * 60_000 });
beforeEach(() => {
  freeze();
  budget.reset();
  __test.reset();
  store.calls.length = 0;
  store.error = null;
  config.APP_TELEMETRY_ENABLED = true;
});
afterEach(() => { __test.reset(); vi.useRealTimers(); });

const jwt = (seconds: number) => ['{"alg":"none"}', JSON.stringify({ exp: Math.ceil(Date.now() / 1000) + seconds - 1 })]
  .map((part) => Buffer.from(part).toString('base64url')).join('.') + '.good';

describe('POST /api/v1/app/telemetry', () => {
  it('takes a batch without an account and answers before it is written', async () => {
    const res = await post(batch(), { 'cf-ipcountry': 'GE' });
    expect(res.status).toBe(204);
    expect(store.calls).toHaveLength(0);
    expect(__test.size()).toBe(1);
  });

  it('keeps a batch whose token is no good, without a user', async () => {
    const res = await post(batch(), { authorization: 'Bearer nonsense' });
    expect(res.status).toBe(204);
    await flushAppTelemetry();
    expect(store.calls[0]).toMatchObject([{ login: null }]);
  });

  it('checks a login once and never makes an account for it', async () => {
    auth.verify.mockClear();
    const token = jwt(3600);
    for (let i = 0; i < 3; i += 1) expect((await post(batch(), { authorization: `Bearer ${token}` })).status).toBe(204);
    await flushAppTelemetry();
    expect(store.calls[0]).toMatchObject([1, 2, 3].map(() => ({ login: { provider: 'supabase', subject: 'zorb' } })));
    expect(auth.verify).toHaveBeenCalledTimes(1);
    expect(users.getOrCreateFromIdentity).not.toHaveBeenCalled();
  });

  it('does not trust a login longer than its token lasts', async () => {
    auth.verify.mockClear();
    const token = jwt(2);
    await post(batch(), { authorization: `Bearer ${token}` });
    vi.setSystemTime(Date.now() + 1_100);
    await post(batch(), { authorization: `Bearer ${token}` });
    await flushAppTelemetry();
    expect(store.calls[0]).toMatchObject([{ login: { subject: 'zorb' } }, { login: null }]);
    expect(auth.verify).toHaveBeenCalledTimes(1);
  });

  it('counts what it holds in bytes', async () => {
    const body = batch({ steps: [[1, 't', 'ბურთი']] });
    await post(body);
    expect(__test.bytes()).toBe(Buffer.byteLength(JSON.stringify(body)));
  });

  it('leaves the login service alone when many tokens come at once', async () => {
    // A minute of its own: the tests before have used some checks.
    vi.setSystemTime(Date.now() + 5 * 60_000);
    config.NODE_ENV = 'staging';
    let sent = 0;
    const checked = async (ip: string, n: number) => {
      auth.verify.mockClear();
      for (let i = 0; i < n; i += 1) {
        const session = phone({ install: `00000000-0000-4000-8000-${String(sent += 1).padStart(12, '0')}` });
        expect((await post(batch({ session }), { 'x-real-ip': ip, authorization: `Bearer ${jwt(3600 + sent)}` })).status).toBe(204);
      }
      return auth.verify.mock.calls.length;
    };
    try {
      // Twenty for an address, sixty for all of them, and the next minute everybody again.
      expect([await checked('192.0.2.1', 22), await checked('192.0.2.2', 22), await checked('192.0.2.3', 22), await checked('192.0.2.4', 2)]).toEqual([20, 20, 20, 0]);
      vi.setSystemTime(Date.now() + 60_000);
      expect(await checked('192.0.2.1', 2)).toBe(2);
    } finally {
      config.NODE_ENV = 'local';
    }
  });

  it('does not even look at the login when there is no room', async () => {
    auth.verify.mockClear();
    const { stopAppTelemetry } = await import('../../src/modules/app-telemetry/app-telemetry.queue.js');
    await stopAppTelemetry();
    expect((await post(batch(), { authorization: `Bearer ${jwt(3600)}` })).status).toBe(503);
    expect(auth.verify).not.toHaveBeenCalled();
  });

  it('refuses an address that has used up its budget, before the batch is read', async () => {
    for (const ip of ['127.0.0.1', '::ffff:127.0.0.1', '::1']) spendBudget(bucketIp(ip), MAX_BYTES_PER_IP_PER_MINUTE, false);
    expect((await post(batch())).status).toBe(429);
    expect((await post({ v: 1, junk: true })).status).toBe(429);
    expect(__test.size()).toBe(0);
  });

  it('counts a problem for more than its text, as it takes more room', async () => {
    for (const ip of ['127.0.0.1', '::ffff:127.0.0.1', '::1']) spendBudget(bucketIp(ip), MAX_BYTES_PER_IP_PER_MINUTE - 10 * PROBLEM_COST, false);
    const session = phone();
    expect((await post(batch({ session, problems: Array.from({ length: 10 }, () => problem(session.id)) }))).status).toBe(429);
    expect((await post(batch())).status).toBe(204);
  });

  it('charges a made-up list of problems no more than a real one', async () => {
    const problems = [{ fatal: true }, ...Array<number>(3_900).fill(0)];
    for (let i = 0; i < 40; i += 1) expect((await post({ problems })).status).toBe(400);
    expect((await post(batch())).status).toBe(204);
  });

  it('ignores a session that started more than 40 days ago', async () => {
    expect((await post(batch({ session: phone({ started: Date.now() - 41 * 86_400_000 }) }))).status).toBe(204);
    expect(__test.size()).toBe(0);
  });

  it('writes a fatal problem before it answers, and says so when it could not', async () => {
    const session = phone();
    const body = batch({ session, problems: [problem(session.id, { fatal: true })] });
    expect((await post(body)).status).toBe(204);
    expect(store.calls).toHaveLength(1);
    store.error = Object.assign(new Error('gone'), { code: 'CONNECTION_CLOSED' });
    expect((await post(body)).status).toBe(503);
    __test.reset();
    store.error = new Error('anything else');
    expect((await post(body)).status).toBe(400);
    expect(__test.size()).toBe(0);
  });

  it('answers 400 to what is not a batch and 413 over 96 KB', async () => {
    expect((await post({ v: 1 })).status).toBe(400);
    expect((await request(app).post('/api/v1/app/telemetry').set('content-type', 'application/json').send('{"v":')).status).toBe(400);
    expect((await post(batch({ filler: 'x'.repeat(97 * 1024) }))).status).toBe(413);
    expect(__test.size()).toBe(0);
  });

  it('answers 503 when there is no room, so the phone keeps the batch', async () => {
    __test.reset();
    const { stopAppTelemetry } = await import('../../src/modules/app-telemetry/app-telemetry.queue.js');
    await stopAppTelemetry();
    expect((await post(batch())).status).toBe(503);
  });

  it('answers 404 when switched off, so the app goes quiet', async () => {
    config.APP_TELEMETRY_ENABLED = false;
    expect((await post(batch())).status).toBe(404);
    expect([__test.size(), store.calls.length]).toEqual([0, 0]);
  });

  it('limits one phone without limiting its neighbours on the same address', async () => {
    const busy = phone({ install: '00000000-0000-4000-8000-0000000000b2' });
    const statuses: number[] = [];
    for (let i = 0; i <= MAX_PER_INSTALL_PER_MINUTE; i += 1) statuses.push((await post(batch({ session: busy, seq: i, steps: [] }))).status);
    expect(statuses).toEqual([...Array<number>(MAX_PER_INSTALL_PER_MINUTE).fill(204), 429]);
    expect((await post(batch())).status).toBe(204);
  });
});

describe('who may read it', () => {
  it('asks for an account on the admin pages and for the ops token on the alerts', async () => {
    for (const path of ['overview', 'problems', `problems/${'a'.repeat(20)}`, 'sessions', `sessions/${phone().id}`]) {
      expect((await request(app).get(`/api/v1/admin/analytics/app-health/${path}`)).status).toBe(401);
    }
    expect((await request(app).put(`/api/v1/admin/analytics/app-health/problems/${'a'.repeat(20)}/state`).send({ state: 'fixed' })).status).toBe(401);
    const before = config.OPS_REPORT_TOKEN;
    config.OPS_REPORT_TOKEN = 'ops-token-for-tests';
    expect((await request(app).get('/api/v1/internal/ops/app-health-alerts').set('x-ops-report-token', 'wrong')).status).toBe(401);
    config.OPS_REPORT_TOKEN = before;
  });
});
