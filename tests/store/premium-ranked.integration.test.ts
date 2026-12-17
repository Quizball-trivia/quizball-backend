import 'express-async-errors';
import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({
  get sql() {
    return db.sql;
  },
}));
const redis = vi.hoisted(() => ({
  isReady: true,
  zAdd: vi.fn(),
  zRem: vi.fn().mockResolvedValue(1),
  zRangeByScore: vi.fn(),
}));
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => redis }));
const sessions = vi.hoisted(() => ({ create: vi.fn(), retrieve: vi.fn() }));
const subscriptions = vi.hoisted(() => ({ retrieve: vi.fn(), update: vi.fn() }));
vi.mock('../../src/modules/store/stripe.js', () => ({ stripe: { accounts: { retrieve: async () => ({ id: 'acct_fixture' }) }, checkout: { sessions }, subscriptions } }));
vi.mock('../../src/http/middleware/auth.js', () => ({
  authMiddleware: vi.fn((req, _res, next) => {
    req.user = { id: b };
    next();
  }),
}));
const url = process.env.ZONE_ITEMS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url))
  throw new Error('Isolated local test database required');
const sql = (db.sql = postgres(url ?? 'postgresql://skipped@127.0.0.1:1/skipped', { max: 5 }));
const { config } = await import('../../src/core/config.js');
const { chargeEntry, refundEntry, rankedAdmission, recoverDirectAuctionEntries, saveRankedAuction, TicketShortage } =
  await import('../../src/modules/store/ranked-entry.js');
const { storeService } = await import('../../src/modules/store/store.service.js');
const { membership, premiumEnabled } = await import('../../src/modules/store/premium.js');
const { premiumRouter } = await import('../../src/modules/store/premium-billing.js');
const app = express().use(express.json()).use('/premium', premiumRouter);
app.use(((err, _req, res, _next) => res.sendStatus(err.statusCode || 500)) as express.ErrorRequestHandler);
const a = randomUUID(),
  b = randomUUID();
const flags = {
  NODE_ENV: 'local',
  DATABASE_URL: url,
  SEASON3_PLAY_ENABLED: true,
  SEASON3_TICKETS_OFF: false,
  PREMIUM_TEST_ENABLED: true,
  NATIVE_IAP_ENABLED: true,
  SEASON3_ITEMS_ENABLED: true,
  SEASON3_ROAD_ENABLED: true,
  SEASON3_REWARDS_ENABLED: true,
  SEASON_PASS_PRICE_COINS: 10000,
  STRIPE_SECRET_KEY: 'sk_test_fixture',
  STRIPE_WEBHOOK_SECRET: 'whsec_fixture',
  STRIPE_ACCOUNT_ID: 'acct_fixture',
  STRIPE_SUCCESS_URL: 'https://staging.quizball.io/profile?purchase=success',
  STRIPE_CANCEL_URL: 'https://staging.quizball.io/store?purchase=cancelled',
  PREMIUM_TEST_RETURN_ORIGIN: 'http://127.0.0.1:3015',
  PREMIUM_LIVE_ENABLED: false,
  REAL_MONEY_ENABLED: true,
};
const prior = Object.fromEntries(Object.keys(flags).map((k) => [k, config[k as keyof typeof config]]));
const balance = async (id: string) => (await sql`select tickets from users where id=${id}`)[0].tickets;

describe.skipIf(!url)('Paid and free ranked seats in PostgreSQL', () => {
  beforeAll(async () => {
    await sql`insert into users(id,nickname,tickets) values (${a},'TestA',1),(${b},'TestB',0)`;
  });
  beforeEach(async () => {
    Object.assign(config, flags);
    await sql`update users set tickets=case when id=${a} then 1 else 0 end where id in (${a},${b})`;
    await sql`delete from premium_test_subscriptions where user_id=${b}`;
    await sql`delete from premium_subscriptions where user_id=${b}`;
  });
  afterAll(async () => {
    Object.assign(config, prior);
    await sql`delete from users where id in (${a},${b})`;
    await sql.end();
  });
  it.each(['ios', 'android'])('recognizes only verified, unexpired %s Premium for the current environment', async (platform) => {
    const [intent] = await sql`insert into native_store_intents
      (user_id,sandbox,platform,sku,slug,paid_until,renewing)
      values (${b},true,${platform},'fixture.year','premium_year',now()+interval '1 day',false) returning id`;
    try {
      expect((await rankedAdmission(b)).allowed).toBe(false);
      await sql`update native_store_intents set reference=${randomUUID()} where id=${intent.id}`;
      expect(await membership(b)).toMatchObject({ provider: platform, plan: 'year', active: true, cancelAtEnd: true });
      expect(await rankedAdmission(b)).toEqual({ allowed: true, priority: true });
      await sql.begin(tx => chargeEntry(tx, 'auction', randomUUID(), [b]));
      expect(await balance(b)).toBe(0);
      await sql`update native_store_intents set sandbox=false where id=${intent.id}`;
      expect((await rankedAdmission(b)).allowed).toBe(false);
      await sql`update native_store_intents set sandbox=true, paid_until=now()-interval '1 second' where id=${intent.id}`;
      expect((await membership(b))?.active).not.toBe(true);
      await expect(sql.begin(tx => chargeEntry(tx, 'auction', randomUUID(), [b]))).rejects.toBeInstanceOf(TicketShortage);
    } finally {
      await sql`delete from native_store_intents where id=${intent.id}`;
    }
  });
  it('sends staging Checkout back to staging and keeps cancellation available with sales off', async () => {
    Object.assign(config, { NODE_ENV: 'staging', PREMIUM_TEST_RETURN_ORIGIN: 'https://staging.quizball.io' });
    const checkout = () => request(app).post('/premium/checkout').send({ plan: 'year' });
    sessions.create.mockResolvedValueOnce({ id: 'cs_test_qa', url: 'https://checkout.stripe.com/c/pay/cs_test_qa', livemode: false });
    await checkout().expect(200);
    expect(sessions.create.mock.calls.at(-1)![0]).toMatchObject({
      success_url: 'https://staging.quizball.io/store?premium=success',
      cancel_url: 'https://staging.quizball.io/store?premium=cancelled',
      metadata: { product: 'quizball_premium_test' },
    });
    config.REAL_MONEY_ENABLED = false;
    await checkout().expect(404);
    expect((await storeService.getWallet(b)).premium).toMatchObject({ mode: 'test', checkoutEnabled: false });
  });
  it('never honors a sandbox purchase in production and requires explicit live enrollment', async () => {
    await sql`insert into premium_test_subscriptions(user_id,plan,state,paid_until) values (${b},'month','active',now()+interval '1 day')`;
    Object.assign(config, {
      NODE_ENV: 'prod', STRIPE_SUCCESS_URL: 'https://quizball.io/profile', STRIPE_CANCEL_URL: 'https://quizball.io/store',
      STRIPE_SECRET_KEY: 'sk_live_fixture',
    });
    expect(premiumEnabled()).toBe(false);
    config.PREMIUM_LIVE_ENABLED = true;
    expect((await storeService.getWallet(b)).premium).toMatchObject({ mode: 'live', active: false });
    expect((await rankedAdmission(b)).priority).toBe(false);
    sessions.create.mockResolvedValueOnce({ id: 'cs_live_qa', url: 'https://checkout.stripe.com/c/pay/cs_live_qa', livemode: true });
    await request(app).post('/premium/checkout').send({plan:'month'}).expect(200);
    expect(sessions.create.mock.calls.at(-1)![0]).toMatchObject({
      success_url: 'https://quizball.io/store?premium=success', metadata: { product: 'quizball_premium' },
    });
    await sql`update premium_subscriptions set state='active',paid_until=now()+interval '1 day' where user_id=${b}`;
    expect((await rankedAdmission(b)).priority).toBe(true);
  });
  it('preserves a live paid term and allows cancellation without working checkout settings', async () => {
    Object.assign(config, {
      NODE_ENV: 'prod', PREMIUM_LIVE_ENABLED: true, STRIPE_SECRET_KEY: 'sk_live_fixture',
      STRIPE_ACCOUNT_ID: undefined, STRIPE_WEBHOOK_SECRET: undefined,
      STRIPE_SUCCESS_URL: undefined, STRIPE_CANCEL_URL: 'https://staging.quizball.io/store',
    });
    const [row] = await sql`insert into premium_subscriptions
      (user_id,plan,state,paid_until,checkout_id,subscription_id)
      values (${b},'month','active',now()+interval '1 day','cs_live_active','sub_active') returning attempt`;
    expect((await storeService.getWallet(b)).premium).toMatchObject({ active: true, checkoutEnabled: false });
    expect(await rankedAdmission(b)).toEqual({ allowed: true, priority: true });
    await request(app).post('/premium/checkout').send({ plan: 'month' }).expect(404);
    const sub = {
      id: 'sub_active', livemode: true, status: 'active', cancel_at_period_end: true,
      metadata: { product: 'quizball_premium', attempt: row.attempt },
      items: { data: [{ quantity: 1, current_period_end: Math.floor(Date.now()/1000)+3600,
        price: { currency: 'usd', unit_amount: 499, recurring: { interval: 'month', interval_count: 1 } } }] },
      latest_invoice: { status: 'paid', amount_paid: 499 },
    };
    const cancel = () => request(app).post('/premium/renewal').send({ renew: false });
    subscriptions.update.mockClear();
    subscriptions.retrieve.mockResolvedValueOnce({ ...sub, metadata: { ...sub.metadata, attempt: randomUUID() } });
    await cancel().expect(409);
    expect(subscriptions.update).not.toHaveBeenCalled();
    config.PREMIUM_LIVE_ENABLED = false;
    subscriptions.retrieve.mockResolvedValue(sub);
    expect((await cancel().expect(200)).body).toMatchObject({ active: true, cancelAtEnd: true, checkoutEnabled: false });
    expect(subscriptions.update).toHaveBeenCalledWith('sub_active', { cancel_at_period_end: true });
    config.STRIPE_SECRET_KEY = undefined;
    expect(await rankedAdmission(b)).toEqual({ allowed: true, priority: true });
    expect((await storeService.getWallet(b)).premium?.active).toBe(true);
  });
  it.each([true, false])('refunds the original ranked debit after changing Premium from %s', async enabled => {
    config.PREMIUM_TEST_ENABLED = enabled;
    const lobbyId = randomUUID();
    await sql`update users set tickets=1 where id=${b}`;
    await sql`insert into premium_test_subscriptions(user_id,plan,state,paid_until)
      values (${b},'month','active',now()+interval '1 day')`;
    await storeService.consumeRankedTickets([a, b], lobbyId);
    expect(await balance(a)).toBe(0);
    expect(await balance(b)).toBe(enabled ? 1 : 0);
    config.PREMIUM_TEST_ENABLED = !enabled;
    await Promise.all([1,2].map(() => storeService.refundRankedTickets([a, b], { lobbyId })));
    expect(await balance(a)).toBe(1);
    expect(await balance(b)).toBe(1);
    expect(await sql`select * from ranked_ticket_entries where entry_id=${lobbyId} and refunded_at is not null`).toHaveLength(2);
  });
  it('requires all test gates', () => {
    expect(premiumEnabled()).toBe(true);
    for (const disabled of [
      { DATABASE_URL: 'postgresql://remote.invalid/db' },
      { NODE_ENV: 'production' },
      { PREMIUM_TEST_ENABLED: false },
      { STRIPE_SECRET_KEY: 'invalid' },
    ]) {
      Object.assign(config, flags, disabled);
      expect(premiumEnabled()).toBe(false);
    }
  });
  for (const game of ['kickoff', 'auction', 'grid'] as const) {
    it(game + ' charges all eligible seats atomically, once, and never refunds a free seat', async () => {
      const id = randomUUID();
      const start = () => sql.begin((tx) => chargeEntry(tx, game, id, [b, a]));
      expect(await rankedAdmission(b)).toEqual({ allowed: false, priority: false });
      await expect(start()).rejects.toBeInstanceOf(TicketShortage);
      expect(await balance(a)).toBe(1);
      await sql`insert into premium_test_subscriptions(user_id,plan,state,paid_until) values (${b},'year','active',now()+interval '1 hour')`;
      expect(await rankedAdmission(b)).toEqual({ allowed: true, priority: true });
      await Promise.all([start(), start(), start()]);
      expect(await balance(a)).toBe(0);
      await sql`update premium_test_subscriptions set paid_until=now()-interval '1 second' where user_id=${b}`;
      expect(await rankedAdmission(b)).toEqual({ allowed: false, priority: false });
      await start();
      for (let n = 0; n < 2; n++) await sql.begin((tx) => refundEntry(tx, game, id));
      expect(await balance(a)).toBe(1);
      expect(await balance(b)).toBe(0);
      await expect(start()).rejects.toThrow('settled');
    });
  }
  it('two queues cannot spend the last ticket twice', async () => {
    const results = await Promise.allSettled(
      (['grid', 'auction'] as const).map((game) => sql.begin((tx) => chargeEntry(tx, game, randomUUID(), [a])))
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await balance(a)).toBe(0);
  });
  it('allows a restarted draft to debit the same lobby after creation failed', async () => {
    const lobbyId = randomUUID();
    await storeService.consumeRankedTickets([a], lobbyId);
    await storeService.refundRankedTickets([a], { lobbyId, restartDraft: true });
    expect(await balance(a)).toBe(1);
    await storeService.consumeRankedTickets([a], lobbyId);
    expect(await balance(a)).toBe(0);
  });
  it('blocks Auction before debit when Redis or its recovery marker cannot be reached', async () => {
    const save = vi.fn();
    const start = () => saveRankedAuction(randomUUID(), [a], save, vi.fn());
    redis.isReady = false;
    try {
      await expect(start()).rejects.toThrow('Redis is unavailable');
    } finally {
      redis.isReady = true;
    }
    redis.zAdd.mockRejectedValueOnce(Error('write failed'));
    await expect(start()).rejects.toThrow('write failed');
    expect(save).not.toHaveBeenCalled();
    expect(await balance(a)).toBe(1);
  });
  it.each([true, false])('recovers an ambiguous direct Auction save after Redis returns (committed=%s)', async (committed) => {
    const matchId = randomUUID();
    redis.zRem.mockClear();
    await expect(saveRankedAuction(matchId, [a], async () => { throw Error('save'); },
      async () => { throw Error('probe'); })).rejects.toThrow('probe');
    expect(redis.zAdd).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ value: matchId }));
    expect(await balance(a)).toBe(0);
    redis.zRangeByScore.mockResolvedValue([matchId]);
    await expect(recoverDirectAuctionEntries(async () => { throw Error('offline'); })).rejects.toThrow('offline');
    expect(redis.zRem).not.toHaveBeenCalled();
    const exists = vi.fn().mockResolvedValue(committed);
    await Promise.all([recoverDirectAuctionEntries(exists), recoverDirectAuctionEntries(exists)]);
    expect(exists).toHaveBeenCalledWith(matchId);
    expect(redis.zRem).toHaveBeenCalledWith(expect.any(String), matchId);
    expect(await balance(a)).toBe(committed ? 0 : 1);
  });
  it('keeps a committed Auction if clearing the recovery marker fails', async () => {
    const id = randomUUID();
    redis.zRem.mockRejectedValueOnce(Error('lost cleanup reply'));
    await expect(saveRankedAuction(id, [a], async () => 'saved', vi.fn())).resolves.toBe('saved');
    redis.zRangeByScore.mockResolvedValue([id]);
    await recoverDirectAuctionEntries(async () => true);
    expect(await balance(a)).toBe(0);
  });
  it('delegates failed queued Auction saves to the existing claim owner', async () => {
    redis.zAdd.mockClear();
    const probe = vi.fn();
    const id = randomUUID();
    await expect(saveRankedAuction(id, [a], async () => { throw Error('save'); }, probe, true)).rejects.toThrow('save');
    expect(redis.zAdd).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(await balance(a)).toBe(0);
    await sql.begin((tx) => refundEntry(tx, 'auction', id));
    expect(await balance(a)).toBe(1);
  });
  it('compensates a failed Redis save only if the match is absent', async () => {
    for (const committed of [false, true]) {
      await expect(
        saveRankedAuction(
          randomUUID(),
          [a],
          async () => {
            throw Error('redis');
          },
          async () => committed
        )
      ).rejects.toThrow('redis');
      expect(await balance(a)).toBe(committed ? 0 : 1);
    }
  });

  it('validates checkout, verifies the completed session and paid invoice, and revokes on failed renewal', async () => {
    const checkout = (body: object) => request(app).post('/premium/checkout').send(body);
    const sync = () => request(app).post('/premium/sync').send({});
    expect((await checkout({ plan: 'month', amount: 1 })).status).toBe(422);
    const sessionId = 'cs_test_' + randomUUID();
    sessions.create.mockResolvedValueOnce({
      id: sessionId,
      url: 'https://checkout.stripe.com/c/pay/' + sessionId,
      livemode: false,
    });
    await checkout({ plan: 'month' }).expect(200);
    const details = sessions.create.mock.calls.at(-1)![0];
    expect(details.line_items[0].price_data.unit_amount).toBe(499);
    const session = {
      ...details,
      id: sessionId,
      status: 'complete',
      subscription: 'sub_' + randomUUID(),
      livemode: false,
    };
    sessions.retrieve.mockResolvedValueOnce({ ...session, client_reference_id: a }).mockResolvedValue(session);
    await sync().expect(409);
    expect((await storeService.getWallet(b)).premium?.active).toBe(false);
    const sub = {
      id: session.subscription,
      metadata: details.metadata,
      status: 'active',
      cancel_at_period_end: false,
      livemode: false,
      items: {
        data: [
          {
            quantity: 1,
            price: { currency: 'usd', unit_amount: 499, recurring: { interval: 'month', interval_count: 1 } },
            current_period_end: Math.floor(Date.now() / 1000) + 3600,
          },
        ],
      },
      latest_invoice: { status: 'paid', amount_paid: 499 },
    };
    subscriptions.retrieve.mockResolvedValueOnce({ ...sub, livemode: true }).mockResolvedValue(sub);
    await sync().expect(409);
    expect((await sync().expect(200)).body.active).toBe(true);
    await checkout({ plan: 'year' }).expect(409);
    subscriptions.retrieve.mockResolvedValue({
      ...sub,
      status: 'past_due',
      latest_invoice: { status: 'open', amount_paid: 0 },
    });
    expect((await sync().expect(200)).body.active).toBe(false);
    expect((await rankedAdmission(b)).allowed).toBe(false);
  });
  it('can switch plans after a rejected checkout without leaving a locked attempt', async () => {
    sessions.create
      .mockRejectedValueOnce({ type: 'StripeInvalidRequestError', statusCode: 400 })
      .mockResolvedValueOnce({
        id: 'cs_test_' + randomUUID(),
        url: 'https://checkout.stripe.com/c/pay/cs_test_fixture',
        livemode: false,
      });
    await request(app).post('/premium/checkout').send({ plan: 'month' }).expect(400);
    await request(app).post('/premium/checkout').send({ plan: 'year' }).expect(200);
    expect(sessions.create.mock.calls.at(-1)![0].line_items[0].price_data.unit_amount).toBe(3999);
  });
  it('keeps Premium independent and charges once for a standalone pass, including concurrent clicks', async () => {
    const { roadFor } = await import('../../src/modules/season-road/season-road.service.js');
    const { setRoadSeasonForTests } = await import('../../src/modules/season-road/road.definitions.js');
    const before = await sql`select id from seasons where starts_at <= now() and ends_at is null`;
    const [created] = before.length ? [] : await sql`insert into seasons(number,status,starts_at)
      values ((select coalesce(max(number),0)+1 from seasons),'open',now()-interval '1 day') returning id`;
    const slug = 's3_season_pass';
    const [product] = await sql`select id,is_active from store_products where slug=${slug}`;
    const buy = (maxPrice: number) => storeService.purchaseWithCoins(b, slug, { maxPrice });
    setRoadSeasonForTests(3);
    try {
      await sql`update store_products set is_active=true where slug=${slug}`;
      await sql`insert into premium_test_subscriptions(user_id,plan,state,paid_until) values (${b},'month','active',now()+interval '1 hour')`;
      await sql`update users set coins=0 where id=${b}`;
      expect(await roadFor(b)).toMatchObject({ passOwned: false, coinPass: { slug, price: 10000 } });
      await expect(buy(10000)).rejects.toMatchObject({ code: 'not_enough_coins' });
      await sql`update users set coins=30000 where id=${b}`;
      await expect(buy(9999)).rejects.toMatchObject({ code: 'price_changed' });
      const results = await Promise.allSettled([buy(10000),buy(10000)]);
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      expect((await storeService.getWallet(b)).coins).toBe(20000);
      expect((await sql`select count(*)::int n from user_inventory where user_id=${b}`)[0].n).toBeGreaterThan(0);
      await sql`delete from premium_test_subscriptions where user_id=${b}`;
      const road = await roadFor(b);
      expect(road).toMatchObject({ passOwned: true });
      expect(road).not.toHaveProperty('coinPass');
      await expect(buy(10000)).rejects.toMatchObject({code:'already_claimed'});

      // A free player who already earned everything has no offer and cannot be charged by a stale link.
      await sql`update users set coins=10000 where id=${a}`;
      await sql`insert into user_inventory(user_id,product_id,quantity)
        select ${a},product_id,1 from user_inventory where user_id=${b}`;
      const complete = await roadFor(a);
      expect(complete).toMatchObject({ passOwned: false });
      expect(complete).not.toHaveProperty('coinPass');
      const buyFree = () => storeService.purchaseWithCoins(a, slug, { maxPrice: 10000 });
      await expect(buyFree()).rejects.toMatchObject({ code: 'already_owned' });
      expect((await storeService.getWallet(a)).coins).toBe(10000);

      // A single missing item still permits the standalone unlock without duplicating other skins.
      await sql`delete from user_inventory where user_id=${a}
        and product_id=(select product_id from user_inventory where user_id=${b} limit 1)`;
      expect(await roadFor(a)).toMatchObject({ coinPass: { slug, price: 10000 } });
      await buyFree();
      expect((await storeService.getWallet(a)).coins).toBe(0);
      expect(await roadFor(a)).toMatchObject({ passOwned: true });
      expect(await sql`select quantity from user_inventory where user_id=${a} and quantity <> 1`).toHaveLength(0);
    } finally {
      setRoadSeasonForTests(null);
      await sql`delete from store_transaction_logs where user_id in (${a},${b})`;
      await sql`update store_products set is_active=${product.is_active} where id=${product.id}`;
      if (created) await sql`delete from seasons where id=${created.id}`;
    }
  });
});
