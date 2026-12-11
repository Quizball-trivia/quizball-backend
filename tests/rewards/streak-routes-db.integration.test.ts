import 'express-async-errors';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

/**
 * Opt-in, real PostgreSQL (REWARDS_TEST_DATABASE_URL): the streak purchase routes refuse an intent made for another
 * account (`expectedUserId`) before anything runs. Invented data only.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.REWARDS_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql) }));
vi.mock('../../src/http/middleware/auth.js', () => ({
  authMiddleware: vi.fn((req, _res, next) => {
    req.user = { id: req.headers['x-test-user'], role: 'user' };
    next();
  }),
}));

const url = process.env.REWARDS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_rewards_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local rewards test database required');

const rewards = await import('../../src/modules/rewards/rewards.service.js');
const streaks = await import('../../src/modules/rewards/streak.service.js');
const { rewardsState } = await import('../../src/modules/rewards/rewards.read.js');
const { rewardsRoutes } = await import('../../src/http/routes/rewards.routes.js');
const { requestIdMiddleware, errorHandler } = await import('../../src/http/middleware/index.js');

const newMember = async () => {
  const id = randomUUID();
  await db.sql`INSERT INTO users (id, nickname, is_guest, country, coins) VALUES (${id}, ${`sr-${id.slice(0, 8)}`}, false, null, 3000)`;
  await db.sql`INSERT INTO reward_profiles (user_id, time_zone, zone_source, zone_set_at) VALUES (${id}, 'UTC', 'browser', '2026-01-01')`;
  await rewardsState(id); // first use: the starter freezes
  await db.sql`UPDATE streak_profiles SET freezes = 1 WHERE user_id = ${id}`;
  return id;
};
const coinsOf = async (u: string) => Number((await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${u}`)[0]!.coins);
const ledger = async (u: string) => Number((await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM streak_ledger WHERE user_id = ${u} AND kind IN ('buy', 'repair')`)[0]!.n);

describe.skipIf(!url)('streak purchase routes: the intent must belong to the signed-in account', () => {
  let app: Express;
  beforeAll(async () => {
    await db.sql`INSERT INTO reward_activation (activated_at, heartbeat_at) VALUES ('2026-01-01T00:00:00Z', now()) ON CONFLICT (id) DO UPDATE SET activated_at = EXCLUDED.activated_at, heartbeat_at = now()`;
    app = express();
    app.use(express.json());
    app.use(requestIdMiddleware);
    app.use('/api/v1/rewards', rewardsRoutes);
    app.use(errorHandler);
  });
  beforeEach(() => {
    rewards.setRewardsEnabledForTests(true);
    streaks.setStreakRuleForTests('win');
  });
  afterAll(async () => {
    rewards.setRewardsEnabledForTests(null);
    streaks.setStreakRuleForTests(null);
    await db.sql.end({ timeout: 5 });
  });

  const freeze = (as: string, body: Record<string, string>) =>
    request(app).post('/api/v1/rewards/streak/freeze').set('x-test-user', as).send(body);

  it('another account: 409 account_mismatch, nothing charged or written, the request id still free', async () => {
    const me = await newMember();
    const requestId = randomUUID();
    const res = await freeze(me, { requestId, expectedUserId: randomUUID() });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('account_mismatch');
    expect(await coinsOf(me)).toBe(3000);
    expect(await ledger(me)).toBe(0);
    expect((await db.sql`SELECT 1 FROM streak_ledger WHERE key = ${`buy:${me}:${requestId}`}`).length).toBe(0);
    // The same id still buys once the account matches.
    const ok = await freeze(me, { requestId, expectedUserId: me });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ coins: 2500, replay: false });
  });

  it('repair is refused the same way, before the repair rules run', async () => {
    const me = await newMember();
    const res = await request(app).post('/api/v1/rewards/streak/repair').set('x-test-user', me)
      .send({ requestId: randomUUID(), lostDay: '2026-12-01', expectedUserId: randomUUID() });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('account_mismatch');
    expect(await coinsOf(me)).toBe(3000);
    expect(await ledger(me)).toBe(0);
  });

  it('the same account (any letter case) proceeds', async () => {
    const me = await newMember();
    const res = await freeze(me, { requestId: randomUUID(), expectedUserId: me.toUpperCase() });
    expect(res.status).toBe(200);
    expect(await coinsOf(me)).toBe(2500);
  });

  it('no expectedUserId (older clients): exactly as before', async () => {
    const me = await newMember();
    const res = await freeze(me, { requestId: randomUUID() });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ coins: 2500, replay: false, state: { freezes: 2 } });
  });
});
