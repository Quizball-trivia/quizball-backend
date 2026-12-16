import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import type Stripe from 'stripe';
import '../setup.js';

/**
 * Opt-in, real PostgreSQL with the full schema and the store catalogue (schema-only copy of the local DB plus its
 * store_products rows, the Season 3 packs and bundles and their items active), e.g.
 *   REAL_MONEY_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_coins
 * Stripe is a fake: sessions and payment intents are made up, events are built from them.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
vi.mock('../../src/modules/store/stripe.js', () => ({ stripe: { checkout: { sessions: {} } } }));

// Recreate legacy Stripe sales only for the historical receipt and refund scenarios below.
const oldCatalogue = vi.hoisted(() => ({ enabled: false }));
vi.mock('../../src/modules/store/real-money.js', async (original) => {
  const real = await original<typeof import('../../src/modules/store/real-money.js')>();
  return { ...real, isSeason3CashOffer: (row: Parameters<typeof real.isSeason3CashOffer>[0]) =>
    oldCatalogue.enabled ? real.isSeason3RealMoneyRow(row) : real.isSeason3CashOffer(row) };
});

const url = process.env.REAL_MONEY_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');

const { config } = await import('../../src/core/config.js');
const { storeService } = await import('../../src/modules/store/store.service.js');
const { realMoneyService, setRealMoneyStripeClientForTests } = await import('../../src/modules/store/real-money.service.js');
const { priceTierForCountry } = await import('../../src/modules/store/price-tier.js');

interface FakeSession {
  id: string;
  url: string;
  status: 'open' | 'complete' | 'expired';
  params: Stripe.Checkout.SessionCreateParams;
  idempotencyKey?: string;
}

interface FakeIntent {
  id: string;
  status: 'requires_capture' | 'succeeded' | 'canceled';
  metadata: Record<string, string>;
  country: string | null;
  /** Presentment amount and currency (Adaptive Pricing), and what was captured of it. */
  amount: number;
  currency: string;
  received: number;
}

interface FakeRefund { id: string; amount: number; currency: string; status: 'pending' | 'succeeded' | 'failed' | 'canceled' }
interface FakeDispute { id: string; payment_intent: string; amount: number; currency: string; status: string }

const US = { country: 'US' };
const GE = { country: 'GE' };

function fakeStripe() {
  const sessions = new Map<string, FakeSession>();
  const intents = new Map<string, FakeIntent>();
  let failNext: { type: string; times: number } | null = null;
  const completed = new Map<string, Stripe.Checkout.Session>();
  const paged = <T,>(all: T[]) => Object.assign(Promise.resolve({ data: all.slice(0, 100), has_more: all.length > 100 }), {
    autoPagingToArray: async () => all,
  });
  const refunds = new Map<string, FakeRefund[]>();
  const disputes = new Map<string, FakeDispute>();
  const intentView = (intent: FakeIntent) => ({
    id: intent.id,
    status: intent.status,
    metadata: intent.metadata,
    amount: intent.amount,
    currency: intent.currency,
    amount_received: intent.status === 'succeeded' ? intent.received : 0,
    latest_charge: { id: `ch_${intent.id}`, payment_method_details: { card: { country: intent.country } } },
  });
  const client = {
    checkout: {
      sessions: {
        create: vi.fn(async (params: Stripe.Checkout.SessionCreateParams, options?: { idempotencyKey?: string }) => {
          if (failNext && failNext.times > 0) {
            failNext.times -= 1;
            throw Object.assign(new Error('stripe failed'), { type: failNext.type });
          }
          const replay = [...sessions.values()].find((existing) => options?.idempotencyKey && existing.idempotencyKey === options.idempotencyKey);
          if (replay) return { id: replay.id, url: replay.url };
          const id = `cs_test_${randomUUID().replaceAll('-', '')}`;
          const session: FakeSession = { id, url: `https://checkout.stripe.com/c/pay/${id}`, status: 'open', params, idempotencyKey: options?.idempotencyKey };
          sessions.set(id, session);
          return { id, url: session.url };
        }),
        expire: vi.fn(async (id: string) => {
          const session = sessions.get(id);
          if (!session || session.status !== 'open') throw new Error(`cannot expire ${session?.status}`);
          session.status = 'expired';
          return { id, status: 'expired' };
        }),
        retrieve: vi.fn(async (id: string) => completed.get(id) ?? ({ id, status: sessions.get(id)?.status, payment_intent: `pi_${id.slice(8)}` })),
      },
    },
    paymentIntents: {
      retrieve: vi.fn(async (id: string) => {
        const intent = intents.get(id);
        return intent ? intentView(intent) : { id, metadata: {} };
      }),
      capture: vi.fn(async (id: string) => {
        const intent = intents.get(id)!;
        if (intent.status === 'requires_capture') {
          intent.status = 'succeeded';
          intent.received = intent.amount;
        }
        return intentView(intent);
      }),
      cancel: vi.fn(async (id: string) => {
        const intent = intents.get(id)!;
        if (intent.status === 'requires_capture') intent.status = 'canceled';
        return intentView(intent);
      }),
    },
    charges: { retrieve: vi.fn() },
    refunds: {
      // Like Stripe: one page of 100, the rest only through auto-pagination.
      list: vi.fn(({ payment_intent }: { payment_intent: string }) => paged([...(refunds.get(payment_intent) ?? [])])),
      create: vi.fn(async ({ payment_intent }: { payment_intent: string }, options?: { idempotencyKey?: string }) => {
        const list = refunds.get(payment_intent) ?? [];
        const existing = list.find((refund) => refund.id === `re_${options?.idempotencyKey}`);
        if (existing) return existing;
        const intent = intents.get(payment_intent)!;
        const left = intent.received - list.filter((r) => r.status === 'succeeded' || r.status === 'pending').reduce((sum, r) => sum + r.amount, 0);
        const refund: FakeRefund = { id: `re_${options?.idempotencyKey ?? randomUUID()}`, amount: left, currency: intent.currency, status: 'succeeded' };
        refunds.set(payment_intent, [...list, refund]);
        return refund;
      }),
    },
    disputes: {
      list: vi.fn(({ payment_intent }: { payment_intent: string }) => paged([...disputes.values()].filter((d) => d.payment_intent === payment_intent))),
    },
  };
  const complete = (id: string, paymentStatus: Stripe.Checkout.Session.PaymentStatus, overrides: Partial<Stripe.Checkout.Session>): Stripe.Checkout.Session => {
    const session = sessions.get(id)!;
    session.status = 'complete';
    const line = session.params.line_items![0].price_data!;
    return {
      id,
      object: 'checkout.session',
      mode: 'payment',
      payment_status: paymentStatus,
      status: 'complete',
      amount_total: line.unit_amount!,
      currency: line.currency,
      currency_conversion: null,
      payment_intent: `pi_${id.slice(8)}`,
      metadata: session.params.metadata as Record<string, string>,
      ...overrides,
    } as Stripe.Checkout.Session;
  };
  const intentFor = (session: Stripe.Checkout.Session, status: FakeIntent['status'], country: string | null): FakeIntent => ({
    id: session.payment_intent as string,
    status,
    metadata: sessions.get(session.id)!.params.payment_intent_data?.metadata as Record<string, string>,
    country,
    amount: session.amount_total!,
    currency: session.currency!,
    received: status === 'succeeded' ? session.amount_total! : 0,
  });
  return {
    client,
    sessions,
    intents,
    refunds,
    disputes,
    failCreate: (type: string, times = 1) => { failNext = { type, times }; },
    /** The signed Checkout session Stripe would send once paid (standard tier: captured at once). */
    paid(id: string, overrides: Partial<Stripe.Checkout.Session> = {}): Stripe.Checkout.Session {
      const session = complete(id, 'paid', overrides);
      intents.set(session.payment_intent as string, intentFor(session, 'succeeded', 'US'));
      completed.set(id, session);
      return session;
    },
    /** A reduced-tier session: the card was only authorized (manual capture), by a card from `country`. */
    authorized(id: string, country: string | null, overrides: Partial<Stripe.Checkout.Session> = {}): Stripe.Checkout.Session {
      const session = complete(id, 'unpaid', overrides);
      intents.set(session.payment_intent as string, intentFor(session, 'requires_capture', country));
      completed.set(id, session);
      return session;
    },
    /** A refund of `amount` (default: everything received) in `status`. */
    refund(pi: string, amount?: number, status: FakeRefund['status'] = 'succeeded'): FakeRefund {
      const intent = intents.get(pi)!;
      const refund: FakeRefund = { id: `re_${randomUUID().slice(0, 12)}`, amount: amount ?? intent.received, currency: intent.currency, status };
      refunds.set(pi, [...(refunds.get(pi) ?? []), refund]);
      return refund;
    },
    dispute(pi: string, status = 'needs_response', amount?: number): FakeDispute {
      const intent = intents.get(pi)!;
      const dispute: FakeDispute = { id: `dp_${randomUUID().slice(0, 12)}`, payment_intent: pi, amount: amount ?? intent.received, currency: intent.currency, status };
      disputes.set(dispute.id, dispute);
      return dispute;
    },
  };
}

describe('price tiers', () => {
  it('by country: lower-income countries are reduced, high-income and unknown ones standard', () => {
    for (const country of ['GE', 'TR', 'BR', 'MX', 'AR', 'CO', 'UA', 'IN', 'ge']) expect(priceTierForCountry(country)).toBe('reduced');
    for (const country of ['US', 'GB', 'DE', 'FR', 'GR', 'ES', 'PT', 'CL', 'UY', 'PA', 'RU', 'XX', 'T1', '', null, undefined]) expect(priceTierForCountry(country)).toBe('standard');
  });

  it('follows the World Bank FY2027 list: Costa Rica and Guyana are high income (standard); 131 reduced economies', async () => {
    const { REDUCED_TIER_COUNTRIES } = await import('../../src/modules/store/price-tier.js');
    for (const country of ['CR', 'GY']) expect(priceTierForCountry(country)).toBe('standard');
    for (const country of ['JO', 'PH', 'LK', 'VN', 'FM', 'ET', 'TG', 'VE', 'CV', 'NA']) expect(priceTierForCountry(country)).toBe('reduced');
    expect(REDUCED_TIER_COUNTRIES.size).toBe(131);
  });
});

describe.skipIf(!url)('Season 3 real-money packs and bundles on real Postgres', () => {
  let stripe: ReturnType<typeof fakeStripe>;
  // The cash Starter Kit and Season Set this suite sells (seeded off sale, switched on at launch with the coin packs), as
  // they were before, and every account it made: put back and removed afterwards.
  const CASH_BUNDLES = ['s3_starter_kit', 's3_season_set'];
  let cashBundlesActive: Array<{ slug: string; is_active: boolean }> = [];
  const made: string[] = [];

  beforeAll(async () => {
    db.sql = postgres(url!, { max: 8, onnotice: () => undefined });
    config.SEASON3_ITEMS_ENABLED = true;
    config.REAL_MONEY_ENABLED = true;
    config.STRIPE_SUCCESS_URL = 'http://localhost:3000/store?purchase=success';
    config.STRIPE_CANCEL_URL = 'http://localhost:3000/store?purchase=cancelled';
    cashBundlesActive = await db.sql<Array<{ slug: string; is_active: boolean }>>`SELECT slug, is_active FROM store_products WHERE slug = ANY(${CASH_BUNDLES}::text[])`;
    await db.sql`UPDATE store_products SET is_active = true WHERE slug = ANY(${CASH_BUNDLES}::text[])`;
  });
  beforeEach(() => {
    oldCatalogue.enabled = true;
    config.SEASON3_ITEMS_ENABLED = true;
    config.REAL_MONEY_ENABLED = true;
    stripe = fakeStripe();
    setRealMoneyStripeClientForTests(stripe.client as never);
  });
  afterAll(async () => {
    config.SEASON3_ITEMS_ENABLED = false;
    config.REAL_MONEY_ENABLED = false;
    for (const row of cashBundlesActive) await db.sql`UPDATE store_products SET is_active = ${row.is_active} WHERE slug = ${row.slug}`;
    if (made.length > 0) {
      await db.sql`DELETE FROM store_webhook_events WHERE object_id IN (SELECT stripe_checkout_id FROM store_purchases WHERE user_id = ANY(${made}::uuid[]))`;
      await db.sql`DELETE FROM store_transaction_logs WHERE user_id = ANY(${made}::uuid[])`;
      await db.sql`DELETE FROM users WHERE id = ANY(${made}::uuid[])`;
    }
    await db.sql?.end();
  });

  type Buyer = { id: string; email: null; is_guest: boolean };
  const user = async (coins = 0): Promise<Buyer> => {
    const [row] = await db.sql<Array<{ id: string }>>`
      INSERT INTO users (id, nickname, coins, email) VALUES (${randomUUID()}, ${`rm-${randomUUID().slice(0, 8)}`}, ${coins}, ${`rm-${randomUUID().slice(0, 8)}@example.test`}) RETURNING id`;
    made.push(row.id);
    return { id: row.id, email: null, is_guest: false };
  };
  const coins = async (userId: string) => (await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${userId}`)[0].coins;
  const setCoins = (userId: string, value: number) => db.sql`UPDATE users SET coins = ${value} WHERE id = ${userId}`;
  const qty = async (userId: string, slug: string) => {
    const [row] = await db.sql<Array<{ quantity: number }>>`
      SELECT ui.quantity FROM user_inventory ui JOIN store_products sp ON sp.id = ui.product_id WHERE ui.user_id = ${userId} AND sp.slug = ${slug}`;
    return row?.quantity ?? 0;
  };
  const grant = async (userId: string, slug: string, quantity = 1) => db.sql`
    INSERT INTO user_inventory (user_id, product_id, quantity) SELECT ${userId}, id, ${quantity} FROM store_products WHERE slug = ${slug}`;
  const purchase = async (sessionId: string) =>
    (await db.sql<Array<{ id: string; status: string; grant_result: unknown; clawback: unknown; tier_check: unknown; withdrawal_waiver_at: Date | null }>>`
      SELECT id, status, grant_result, clawback, tier_check, withdrawal_waiver_at FROM store_purchases WHERE stripe_checkout_id = ${sessionId}`)[0];
  const claimRow = async (userId: string, key = 'starter_kit') =>
    (await db.sql<Array<{ status: string; purchase_id: string }>>`SELECT status, purchase_id FROM store_chest_claims WHERE user_id = ${userId} AND chest_id = ${key}`)[0] ?? null;
  const offer = async (userId: string, slug: string, pricing: { country: string | null; standard?: boolean } = US) => {
    const found = (await realMoneyService.listOffers(userId, pricing)).offers.find((o) => o.slug === slug);
    if (!found) throw new Error(`no offer ${slug}`);
    return found;
  };
  const hashFor = async (u: Buyer, slug: string, pricing: { country: string | null; standard?: boolean } = US, choice?: string) => {
    const found = await offer(u.id, slug, pricing);
    return choice ? found.choices!.find((c) => c.slug === choice)!.quoteHash : found.quoteHash;
  };
  const BALL = 'zm_ball_aztec86';
  const checkout = async (u: Buyer, slug: string, pricing: { country: string | null; standard?: boolean } = US) => {
    const choice = slug === 's3_starter_kit' ? BALL : undefined;
    const result = await realMoneyService.createCheckout(u, slug, await hashFor(u, slug, pricing, choice), { ...pricing, choice });
    const sessionId = result.url.split('/').pop()!;
    return { ...result, sessionId };
  };
  /** What the webhook does with a standard-tier session: read what Stripe received, then fulfil. */
  const fulfil = async (session: Stripe.Checkout.Session, eventId = `evt_${randomUUID()}`) =>
    storeService.fulfillCheckout(session.id, session.payment_intent as string, {
      id: eventId,
      type: 'checkout.session.completed',
      session,
      received: await realMoneyService.paymentReceived(session),
    });
  /** What the webhook does with a reduced-tier session: settle the hold, then fulfil a captured one. */
  const settle = async (session: Stripe.Checkout.Session, eventId = `evt_${randomUUID()}`) => {
    const event = { id: eventId, type: 'checkout.session.completed' };
    const captured = await realMoneyService.settleReducedTier(event, session);
    if (captured) await storeService.fulfillCheckout(session.id, captured.paymentIntentId, { ...event, session, captured });
    return captured;
  };

  it('sells three freezes at 99 cents once per paid session and reverses only available freezes', async () => {
    const { setRewardsEnabledForTests } = await import('../../src/modules/rewards/rewards.service.js');
    const me = await user();
    const slug = 's3_streak_freezes_3';
    const balance = async () => (await db.sql`SELECT freezes FROM streak_profiles WHERE user_id = ${me.id}`)[0].freezes;
    const [original] = await db.sql`SELECT is_active FROM store_products WHERE slug = ${slug}`;
    await db.sql`UPDATE store_products SET is_active = true WHERE slug = ${slug}`;
    try {
      setRewardsEnabledForTests(false);
      expect((await realMoneyService.listOffers(me.id, US)).offers.some(o => o.slug === slug)).toBe(false);
      setRewardsEnabledForTests(true);
      await db.sql`INSERT INTO streak_profiles (user_id, freezes) VALUES (${me.id}, 0)`;
      const { sessionId, quote } = await checkout(me, slug, GE);
      expect(quote).toMatchObject({ kind: 'freeze_pack', tier: 'standard', currency: 'usd', priceCents: 99 });
      const session = stripe.paid(sessionId);
      await fulfil(session);
      await fulfil(session);
      expect(await balance()).toBe(3);
      expect(await coins(me.id)).toBe(0);
      expect((await purchase(sessionId)).grant_result).toMatchObject({ freezes: 3 });
      expect((await purchase(sessionId)).withdrawal_waiver_at).toBeInstanceOf(Date);
      await expect(checkout(me, slug)).rejects.toMatchObject({ statusCode: 409 });
      await db.sql`UPDATE streak_profiles SET freezes = 2 WHERE user_id = ${me.id}`;
      const pi = session.payment_intent as string;
      stripe.refund(pi);
      await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, pi);
      expect(await balance()).toBe(0);
      const race = await checkout(me, slug);
      await db.sql`UPDATE streak_profiles SET freezes = 1 WHERE user_id = ${me.id}`;
      await fulfil(stripe.paid(race.sessionId));
      expect((await purchase(race.sessionId)).grant_result).toMatchObject({ nothingLeft: true });
      expect((await purchase(race.sessionId)).withdrawal_waiver_at).toBeNull();
      expect(await balance()).toBe(1);
    } finally {
      setRewardsEnabledForTests(null);
      await db.sql`UPDATE store_products SET is_active = ${original.is_active} WHERE slug = ${slug}`;
    }
  });

  describe('catalogue and offers', () => {
    it('lists exactly Lineup A, no helplines and no bonus anywhere, in the tier of the request country', async () => {
      const me = await user();
      const us = await realMoneyService.listOffers(me.id, US);
      expect(us.tier).toBe('standard');
      const price = (list: typeof us) => Object.fromEntries(list.offers.map((o) => [o.slug, o.quote.priceCents]));
      expect(price(us)).toEqual({ s3_starter_kit: 199, s3_coins_8500: 499, s3_coins_18000: 999, s3_coins_38000: 1999, s3_season_set: 799, s3_season_pass: 799 });
      const ge = await realMoneyService.listOffers(me.id, GE);
      expect(ge.tier).toBe('reduced');
      expect(price(ge)).toEqual({ s3_starter_kit: 99, s3_coins_8500: 299, s3_coins_18000: 599, s3_coins_38000: 1199, s3_season_set: 449, s3_season_pass: 449 });
      expect(ge.offers.every((o) => o.quote.tier === 'reduced' && o.standardPriceCents > o.quote.priceCents)).toBe(true);
      expect(price(await realMoneyService.listOffers(me.id, { country: 'GE', standard: true }))).toEqual(price(us));
      expect((await realMoneyService.listOffers(me.id, { country: null })).tier).toBe('standard');
      for (const o of us.offers) expect(o.quote.items.every((item) => item.type === 'cosmetic')).toBe(true);
      expect(JSON.stringify(us)).not.toMatch(/bonus|helpline/i);
    });

    it('bundles: limits, store value and its "≈ $" at the $9.99 pack rate of the tier', async () => {
      const me = await user();
      const kit = await offer(me.id, 's3_starter_kit');
      expect(kit).toMatchObject({ limit: 'account', claimed: false, storeValue: 8600, storeValueCents: Math.round((8600 * 999) / 18000) });
      expect(kit.choices!.map((c) => c.slug)).toEqual(['zm_ball_aztec86', 'zm_ball_tricolour98', 'zm_ball_waves22']);
      expect(kit.quote).toMatchObject({ coins: 5000, choice: 'zm_ball_aztec86', totalCoins: 5000 });
      expect(kit.quote.items.map((item) => item.slug).sort()).toEqual(['profile_frame_kickabout', 'zm_ball_aztec86']);
      const set = await offer(me.id, 's3_season_set', GE);
      expect(set).toMatchObject({ limit: 'season', storeValue: 16000, storeValueCents: Math.round((16000 * 599) / 18000), choices: null });
      expect((await offer(me.id, 's3_coins_8500')).limit).toBeNull();
    });

    it('a bundle with a helpline in it is not quoted or sold', async () => {
      const slug = `s3_test_${randomUUID().slice(0, 8)}`;
      await db.sql`INSERT INTO store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
        VALUES (${slug}, 'chest', '{"en":"Bad"}', '{}', 499, 'usd', ${db.sql.json({ season: 3, chestId: 'bad', coins: 1, reducedPriceCents: 299, contents: [{ slug: 'zm_helpline_fifty', quantity: 1 }] })}, true, 9999)`;
      try {
        const me = await user();
        expect((await realMoneyService.listOffers(me.id, US)).offers.map((o) => o.slug)).not.toContain(slug);
        await expect(realMoneyService.createCheckout(me, slug, 'f'.repeat(64), { ...US })).rejects.toMatchObject({ statusCode: 500 });
      } finally {
        await db.sql`DELETE FROM store_products WHERE slug = ${slug}`;
      }
    });
  });

  describe('checkout', () => {
    it('standard tier: card only, captured at once, catalogue price, quote hash, the waiver line on Stripe\'s page', async () => {
      const me = await user();
      const { sessionId, quote, quoteHash } = await checkout(me, 's3_coins_8500');
      expect(quote).toMatchObject({ kind: 'coin_pack', tier: 'standard', priceCents: 499, currency: 'usd', coins: 8500, totalCoins: 8500 });
      const session = stripe.sessions.get(sessionId)!;
      expect(session.params.line_items![0].price_data).toMatchObject({ currency: 'usd', unit_amount: 499 });
      expect(session.params.payment_method_types).toEqual(['card']);
      expect(session.params.payment_intent_data?.capture_method).toBeUndefined();
      expect(session.params.metadata).toMatchObject({ productSlug: 's3_coins_8500', quoteHash, tier: 'standard', waiverLocale: 'en' });
      expect(session.params.locale).toBe('en');
      expect(session.params.custom_text?.submit).toEqual({ message: expect.stringContaining('14-day right of withdrawal') });
      expect(session.params.success_url).toBe('http://localhost:3000/store?purchase=success&session={CHECKOUT_SESSION_ID}');
      expect(session.idempotencyKey).toBe(`qb-checkout-${session.params.metadata!.purchaseId}`);
      const row = await purchase(sessionId);
      expect(row.status).toBe('pending');
      // Consent is the payment on Stripe's page under that line: recorded when it is granted, not before.
      expect(row.withdrawal_waiver_at).toBeNull();
      await fulfil(stripe.paid(sessionId));
      expect((await purchase(sessionId)).withdrawal_waiver_at).toBeInstanceOf(Date);
    });

    it('the waiver line and Stripe page follow the buyer\'s language (Georgian: our line, Stripe picks the page language)', async () => {
      const me = await user();
      for (const [locale, stripeLocale, text] of [['ka', 'auto', '14-დღიან'], ['pt', 'pt-BR', '14 dias'], ['de', 'de', '14-tägiges']] as const) {
        const { url } = await realMoneyService.createCheckout(me, 's3_coins_8500', await hashFor(me, 's3_coins_8500'), { ...US, locale });
        const params = stripe.sessions.get(url.split('/').pop()!)!.params;
        expect(params.locale).toBe(stripeLocale);
        expect((params.custom_text!.submit as { message: string }).message).toContain(text);
        expect((params.custom_text!.submit as { message: string }).message.length).toBeLessThanOrEqual(1200);
      }
    });

    it('reduced tier: the reduced price, and the card is only authorized (manual capture)', async () => {
      const me = await user();
      const { sessionId, quote } = await checkout(me, 's3_coins_18000', GE);
      expect(quote).toMatchObject({ tier: 'reduced', priceCents: 599, coins: 18000 });
      const session = stripe.sessions.get(sessionId)!;
      expect(session.params.line_items![0].price_data!.unit_amount).toBe(599);
      expect(session.params.payment_intent_data).toMatchObject({ capture_method: 'manual', metadata: { tier: 'reduced' } });
      expect(session.params.metadata).toMatchObject({ tier: 'reduced' });
    });

    it('the request country changed since the offer (reduced hash, standard request): refused before Stripe', async () => {
      const me = await user();
      const reducedHash = await hashFor(me, 's3_coins_8500', GE);
      await expect(realMoneyService.createCheckout(me, 's3_coins_8500', reducedHash, { ...US })).rejects.toMatchObject({ statusCode: 409, code: 'price_changed' });
      expect(stripe.client.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it('refuses a tampered or missing quote hash, an inactive product, the switch off and guests; a waiver flag is not needed', async () => {
      const me = await user();
      const ok = { ...US };
      await expect(realMoneyService.createCheckout(me, 's3_coins_8500', 'f'.repeat(64), ok)).rejects.toMatchObject({ statusCode: 409, code: 'price_changed' });
      await expect(realMoneyService.createCheckout(me, 's3_coins_8500', undefined, ok)).rejects.toMatchObject({ statusCode: 400 });
      const hash = await hashFor(me, 's3_coins_8500');
      await expect(realMoneyService.createCheckout({ ...me, is_guest: true }, 's3_coins_8500', hash, ok)).rejects.toMatchObject({ statusCode: 403 });
      await db.sql`UPDATE store_products SET is_active = false WHERE slug = 's3_coins_8500'`;
      try {
        await expect(realMoneyService.createCheckout(me, 's3_coins_8500', hash, ok)).rejects.toMatchObject({ statusCode: 404 });
      } finally {
        await db.sql`UPDATE store_products SET is_active = true WHERE slug = 's3_coins_8500'`;
      }
      config.SEASON3_ITEMS_ENABLED = false;
      await expect(realMoneyService.createCheckout(me, 's3_coins_8500', hash, ok)).rejects.toMatchObject({ statusCode: 404 });
      expect(stripe.client.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it('cash switch off: nothing is listed or sold for money, on either checkout; paid sessions still deliver', async () => {
      const me = await user();
      const pending = await checkout(me, 's3_coins_8500');
      const hash = await hashFor(me, 's3_coins_18000');
      config.REAL_MONEY_ENABLED = false;
      const listed = (await storeService.listProducts()).items;
      expect(listed.filter((p) => p.type === 'coin_pack' || p.type === 'chest')).toEqual([]);
      expect(listed.some((p) => p.slug === 'zm_ball_aztec86')).toBe(true);
      await expect(realMoneyService.listOffers(me.id, US)).rejects.toMatchObject({ statusCode: 403, code: 'feature_disabled' });
      await expect(realMoneyService.createCheckout(me, 's3_coins_18000', hash, { ...US })).rejects.toMatchObject({ statusCode: 403, code: 'feature_disabled' });
      await expect(storeService.createCheckoutSession(me.id, 's3_coins_18000', { user: me, quoteHash: hash })).rejects.toMatchObject({ statusCode: 403 });
      // With Season 3 on, the switch also covers the legacy Stripe path (its coin packs are not sold then anyway).
      await expect(storeService.createCheckoutSession(me.id, 'ticket_pack_1', { user: me })).rejects.toMatchObject({ statusCode: 404 });
      // Retired coin ticket packs stay hidden regardless of the cash switch.
      expect(listed.filter((p) => p.type === 'ticket_pack').map((p) => p.slug).sort()).toEqual([]);
      expect(stripe.client.checkout.sessions.create).toHaveBeenCalledTimes(1);
      await fulfil(stripe.paid(pending.sessionId));
      expect(await coins(me.id)).toBe(8500);
    });

    it('Season 3 and cash both off (prod today): the catalogue excludes retired ticket packs', async () => {
      config.SEASON3_ITEMS_ENABLED = false;
      config.REAL_MONEY_ENABLED = false;
      const listed = (await storeService.listProducts()).items;
      const legacy = await db.sql<Array<{ slug: string }>>`
        SELECT slug FROM store_products WHERE is_active AND type IN ('coin_pack', 'ticket_pack', 'avatar', 'chance_card')
          AND NOT (type = 'coin_pack' AND metadata->>'season' IS NOT DISTINCT FROM '3') ORDER BY sort_order, created_at`;
      expect(listed.map((p) => p.slug).sort()).toEqual(legacy.map((r) => r.slug).sort());
      expect(listed.filter((p) => p.type === 'ticket_pack').map((p) => p.slug).sort()).toEqual([]);
      expect(listed.some((p) => p.slug.startsWith('coin_pack_'))).toBe(true);
      // The legacy Stripe path is not refused by the cash switch (it fails here only because Stripe is a stub).
      await expect(storeService.createCheckoutSession((await user()).id, 'coin_pack_100')).rejects.not.toMatchObject({ code: 'feature_disabled' });
    });

    it('flag off: Season 3 packs and bundles leave the catalogue and the legacy coin packs stay', async () => {
      config.SEASON3_ITEMS_ENABLED = false;
      const slugs = (await storeService.listProducts()).items.map((p) => p.slug);
      expect(slugs.some((slug) => slug.startsWith('s3_'))).toBe(false);
      config.SEASON3_ITEMS_ENABLED = true;
      const on = (await storeService.listProducts()).items.map((p) => p.slug);
      expect(on).toEqual(expect.arrayContaining(['s3_starter_kit', 's3_coins_8500', 's3_season_set']));
      expect(on).not.toEqual(expect.arrayContaining(['s3_coins_1500']));
      expect(on.filter((slug) => slug.startsWith('coin_pack_'))).toEqual([]);
    });

    it('a definite Stripe refusal fails the purchase; a lost response is replayed with the same idempotency key', async () => {
      const me = await user();
      stripe.failCreate('StripeInvalidRequestError');
      await expect(realMoneyService.createCheckout(me, 's3_coins_8500', await hashFor(me, 's3_coins_8500'), { ...US })).rejects.toMatchObject({ statusCode: 502 });
      expect((await db.sql<Array<{ status: string }>>`SELECT status FROM store_purchases WHERE user_id = ${me.id}`).map((r) => r.status)).toEqual(['failed']);
      stripe.failCreate('StripeConnectionError');
      const { sessionId } = await checkout(me, 's3_coins_8500');
      expect(stripe.sessions.size).toBe(1);
      expect((await purchase(sessionId)).status).toBe('pending');
    });
  });

  describe('fulfilment (standard tier)', () => {
    it('grants the pack once; the same event twice, a second event and concurrent deliveries grant nothing more', async () => {
      const me = await user(100);
      const { sessionId } = await checkout(me, 's3_coins_38000');
      const session = stripe.paid(sessionId);
      const eventId = `evt_${randomUUID()}`;
      await Promise.all([fulfil(session, eventId), fulfil(session), fulfil(session)]);
      await fulfil(session, eventId);
      await storeService.fulfillCheckout(session.id, session.payment_intent as string, { id: `evt_${randomUUID()}`, type: 'checkout.session.async_payment_succeeded', session });
      expect(await coins(me.id)).toBe(100 + 38000);
      expect((await purchase(sessionId)).grant_result).toMatchObject({ coins: 38000, totalCoins: 38000 });
    });

    it('refuses a session that is unpaid, for another amount or with another quote hash, granting nothing', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500');
      for (const overrides of [{ payment_status: 'unpaid' as const }, { amount_total: 1 }, { metadata: { purchaseId: 'x', quoteHash: 'y' } }]) {
        await expect(fulfil(stripe.paid(sessionId, overrides))).rejects.toBeDefined();
      }
      expect(await coins(me.id)).toBe(0);
      expect((await purchase(sessionId)).status).toBe('pending');
    });

    it('a standard price paid with a card from a reduced-tier country is fine (it is the higher price)', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500', { country: 'GE', standard: true });
      const session = stripe.paid(sessionId);
      stripe.intents.get(session.payment_intent as string)!.country = 'GE';
      await fulfil(session);
      expect(await coins(me.id)).toBe(8500);
    });

    it('expired session fails the purchase; one failed locally (lost response) but paid is delivered as quoted', async () => {
      const me = await user();
      const first = await checkout(me, 's3_coins_8500');
      await realMoneyService.closeUnpaidCheckout({ id: `evt_${randomUUID()}`, type: 'checkout.session.expired' }, { id: first.sessionId, metadata: {} });
      expect((await purchase(first.sessionId)).status).toBe('failed');
      const second = await checkout(me, 's3_coins_8500');
      await db.sql`UPDATE store_purchases SET status = 'failed' WHERE stripe_checkout_id = ${second.sessionId}`;
      await fulfil(stripe.paid(second.sessionId));
      expect((await purchase(second.sessionId)).status).toBe('completed');
      expect(await coins(me.id)).toBe(8500);
    });

    it('paid in another currency (Adaptive Pricing): checked against the converted source amount', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500');
      const gel = { amount_total: 1344, currency: 'gel' };
      await expect(fulfil(stripe.paid(sessionId, { ...gel, currency_conversion: { amount_total: 498, amount_subtotal: 498, fx_rate: '2.69', source_currency: 'usd' } as never }))).rejects.toBeDefined();
      await fulfil(stripe.paid(sessionId, { ...gel, currency_conversion: { amount_total: 499, amount_subtotal: 499, fx_rate: '2.69', source_currency: 'usd' } as never }));
      expect(await coins(me.id)).toBe(8500);
    });
  });

  describe('reduced tier: enforced by the card country', () => {
    it('a card from a reduced-tier country is captured and granted, once, even when the event is replayed', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_18000', GE);
      const session = stripe.authorized(sessionId, 'GE');
      const eventId = `evt_${randomUUID()}`;
      expect(await settle(session, eventId)).toMatchObject({ paymentIntentId: session.payment_intent, cardCountry: 'GE', status: 'succeeded', amountReceived: 599, currency: 'usd' });
      await settle(session, eventId);
      await settle(session);
      expect(stripe.client.paymentIntents.capture).toHaveBeenCalledTimes(1);
      expect(stripe.client.paymentIntents.capture).toHaveBeenCalledWith(session.payment_intent, {}, { idempotencyKey: `qb-capture-${(await purchase(sessionId)).id}` });
      expect(await coins(me.id)).toBe(18000);
      expect(await purchase(sessionId)).toMatchObject({ status: 'completed', tier_check: { outcome: 'captured', cardCountry: 'GE' } });
    });

    it('a card from a standard-tier country is voided: never charged, nothing granted, the status says why', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_18000', GE);
      const session = stripe.authorized(sessionId, 'DE');
      expect(await settle(session)).toBeNull();
      expect(stripe.client.paymentIntents.capture).not.toHaveBeenCalled();
      expect(stripe.client.paymentIntents.cancel).toHaveBeenCalledTimes(1);
      expect(stripe.intents.get(session.payment_intent as string)!.status).toBe('canceled');
      expect(await coins(me.id)).toBe(0);
      expect(await purchase(sessionId)).toMatchObject({ status: 'failed', grant_result: null, tier_check: { outcome: 'voided', reason: 'tier_mismatch', cardCountry: 'DE' } });
      expect(await realMoneyService.getPurchaseStatus(me.id, sessionId)).toMatchObject({ status: 'failed', voided: { reason: 'tier_mismatch', cardCountry: 'DE' } });
      // Replays don't grant either; the released hold is not a refund to claw back.
      await settle(session);
      expect(await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, session.payment_intent as string)).toBe('ignored');
      expect(await coins(me.id)).toBe(0);
      // The same buyer can then pay the standard price.
      const again = await checkout(me, 's3_coins_18000', { country: 'GE', standard: true });
      expect(again.quote).toMatchObject({ tier: 'standard', priceCents: 999 });
    });

    it('#5 a card from Costa Rica or Guyana (high income) is voided at capture, not given the reduced price', async () => {
      const me = await user();
      for (const country of ['CR', 'GY']) {
        const { sessionId } = await checkout(me, 's3_coins_8500', GE);
        expect(await settle(stripe.authorized(sessionId, country))).toBeNull();
        expect(await purchase(sessionId)).toMatchObject({ status: 'failed', tier_check: { outcome: 'voided', reason: 'tier_mismatch', cardCountry: country } });
      }
      expect(stripe.client.paymentIntents.capture).not.toHaveBeenCalled();
      expect(await coins(me.id)).toBe(0);
    });

    it('an unknown card country counts as standard: voided', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500', GE);
      await settle(stripe.authorized(sessionId, null));
      expect(await purchase(sessionId)).toMatchObject({ status: 'failed', tier_check: { reason: 'tier_mismatch' } });
    });

    it('a reduced-tier purchase is never granted on "paid" alone, nor with a capture for another card', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500', GE);
      await expect(fulfil(stripe.paid(sessionId))).rejects.toBeDefined();
      const session = stripe.authorized(sessionId, 'GE');
      await expect(storeService.fulfillCheckout(session.id, session.payment_intent as string, { id: `evt_${randomUUID()}`, type: 'checkout.session.completed', session, captured: { paymentIntentId: 'pi_other', cardCountry: 'GE', status: 'succeeded', amountReceived: 299, currency: 'usd' } })).rejects.toBeDefined();
      await expect(storeService.fulfillCheckout(session.id, session.payment_intent as string, { id: `evt_${randomUUID()}`, type: 'checkout.session.completed', session, captured: { paymentIntentId: session.payment_intent as string, cardCountry: 'US', status: 'succeeded', amountReceived: 299, currency: 'usd' } })).rejects.toBeDefined();
      expect(await coins(me.id)).toBe(0);
      expect((await purchase(sessionId)).status).toBe('pending');
    });

    it('a session that no longer matches its purchase (amount) is voided, not captured', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500', GE);
      await settle(stripe.authorized(sessionId, 'GE', { amount_total: 1 }));
      expect(stripe.client.paymentIntents.capture).not.toHaveBeenCalled();
      expect(await purchase(sessionId)).toMatchObject({ status: 'failed', tier_check: { outcome: 'voided', reason: 'quote_mismatch' } });
    });

    it('a webhook that never came: a lapsed hold frees the claim for a new checkout; a live hold keeps it', async () => {
      const me = await user();
      const first = await checkout(me, 's3_starter_kit', GE);
      const session = stripe.authorized(first.sessionId, 'GE');
      const hash = await hashFor(me, 's3_starter_kit', GE, BALL);
      const input = { ...GE, choice: BALL };
      await expect(realMoneyService.createCheckout(me, 's3_starter_kit', hash, input)).rejects.toMatchObject({ code: 'already_claimed' });
      stripe.intents.get(session.payment_intent as string)!.status = 'canceled';
      const second = await realMoneyService.createCheckout(me, 's3_starter_kit', hash, input);
      expect((await purchase(first.sessionId)).status).toBe('failed');
      expect((await claimRow(me.id))!.purchase_id).toBe(stripe.sessions.get(second.url.split('/').pop()!)!.params.metadata!.purchaseId);
    });

    it('a late webhook after the claim moved to another checkout voids its hold (claim_taken)', async () => {
      const me = await user();
      const first = await checkout(me, 's3_starter_kit', GE);
      const late = stripe.authorized(first.sessionId, 'GE');
      // The first purchase was given up (e.g. no session id after 65 minutes) and a second checkout holds the claim.
      await db.sql`UPDATE store_purchases SET status = 'failed' WHERE stripe_checkout_id = ${first.sessionId}`;
      await db.sql`DELETE FROM store_chest_claims WHERE user_id = ${me.id}`;
      const second = await checkout(me, 's3_starter_kit', GE);
      expect(await settle(late)).toBeNull();
      expect(stripe.client.paymentIntents.capture).not.toHaveBeenCalled();
      expect(await purchase(first.sessionId)).toMatchObject({ status: 'failed', tier_check: { outcome: 'voided', reason: 'claim_taken' } });
      expect((await claimRow(me.id))!.purchase_id).toBe(stripe.sessions.get(second.sessionId)!.params.metadata!.purchaseId);
      expect(await coins(me.id)).toBe(0);
    });

    it('a hold captured outside the webhook for a standard-tier card is refunded, failed and frees its claim (never pending for good)', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_starter_kit', GE);
      const session = stripe.authorized(sessionId, 'DE');
      const intent = stripe.intents.get(session.payment_intent as string)!;
      intent.status = 'succeeded';
      intent.received = intent.amount;
      expect(await settle(session)).toBeNull();
      expect(await settle(session)).toBeNull();
      // Refunded once: the replay sees Stripe already shows it refunded.
      expect(stripe.client.refunds.create).toHaveBeenCalledTimes(1);
      expect(stripe.refunds.get(session.payment_intent as string)).toHaveLength(1);
      expect(await coins(me.id)).toBe(0);
      expect(await purchase(sessionId)).toMatchObject({ status: 'failed', tier_check: { outcome: 'refunded', reason: 'tier_mismatch', cardCountry: 'DE' } });
      expect(await claimRow(me.id)).toBeNull();
      expect(await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, session.payment_intent as string)).toBe('ignored');
    });

    it('a hold whose purchase no longer exists is voided', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500', GE);
      const session = stripe.authorized(sessionId, 'GE', { metadata: { ...stripe.sessions.get(sessionId)!.params.metadata as Record<string, string>, purchaseId: randomUUID() } });
      expect(await settle(session)).toBeNull();
      expect(stripe.intents.get(session.payment_intent as string)!.status).toBe('canceled');
    });

    it('voiding a Starter Kit frees its once-per-account claim', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_starter_kit', GE);
      expect(await claimRow(me.id)).toMatchObject({ status: 'reserved' });
      await settle(stripe.authorized(sessionId, 'FR'));
      expect(await claimRow(me.id)).toBeNull();
      expect(await offer(me.id, 's3_starter_kit', GE)).toMatchObject({ claimed: false });
    });
  });

  describe('bundles', () => {
    it('Starter Kit: the pick is required, must be one of the three, and decides the quote', async () => {
      const me = await user();
      const hash = await hashFor(me, 's3_starter_kit', US, 'zm_ball_waves22');
      await expect(realMoneyService.createCheckout(me, 's3_starter_kit', hash, { ...US })).rejects.toMatchObject({ statusCode: 400 });
      await expect(realMoneyService.createCheckout(me, 's3_starter_kit', hash, { ...US, choice: 'zm_ball_goldfinal06' })).rejects.toMatchObject({ statusCode: 400 });
      await expect(realMoneyService.createCheckout(me, 's3_starter_kit', hash, { ...US, choice: 'zm_ball_aztec86' })).rejects.toMatchObject({ statusCode: 409, code: 'price_changed' });
      const { quote, url } = await realMoneyService.createCheckout(me, 's3_starter_kit', hash, { ...US, choice: 'zm_ball_waves22' });
      expect(quote).toMatchObject({ choice: 'zm_ball_waves22', priceCents: 199, coins: 5000 });
      await fulfil(stripe.paid(url.split('/').pop()!));
      expect(await coins(me.id)).toBe(5000);
      expect(await qty(me.id, 'zm_ball_waves22')).toBe(1);
      expect(await qty(me.id, 'profile_frame_kickabout')).toBe(1);
      expect(await qty(me.id, 'zm_ball_aztec86')).toBe(0);
    });

    it('owned items become coins at 75% of their store price, in the quote and the Stripe description', async () => {
      const me = await user();
      await grant(me.id, 'zm_ball_aztec86');
      await grant(me.id, 'profile_frame_kickabout');
      const kit = await offer(me.id, 's3_starter_kit');
      expect(kit.choices!.find((c) => c.slug === 'zm_ball_aztec86')!.quote.converted.map((c) => [c.slug, c.coins]).sort()).toEqual([['profile_frame_kickabout', 450], ['zm_ball_aztec86', 2250]]);
      expect(kit.choices!.find((c) => c.slug === 'zm_ball_waves22')!.quote.converted.map((c) => c.slug)).toEqual(['profile_frame_kickabout']);
      const { quote, sessionId } = await checkout(me, 's3_starter_kit');
      expect(quote.totalCoins).toBe(5000 + 2250 + 450);
      expect(stripe.sessions.get(sessionId)!.params.line_items![0].price_data!.product_data!.description).toContain('already owned, +2,250 coins instead');
      await fulfil(stripe.paid(sessionId));
      expect(await coins(me.id)).toBe(7700);
      expect(await qty(me.id, 'zm_ball_aztec86')).toBe(1);
    });

    it('Season Set: a cosmetic bought after the quote is paid as its coins (late)', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_season_set');
      await grant(me.id, 'zm_cel_sky');
      await fulfil(stripe.paid(sessionId));
      expect(await qty(me.id, 'zm_ball_season3')).toBe(1);
      expect(await qty(me.id, 'zm_cel_sky')).toBe(1);
      expect(await coins(me.id)).toBe(3000 + 3750);
      expect((await purchase(sessionId)).grant_result).toMatchObject({ converted: [expect.objectContaining({ slug: 'zm_cel_sky', coins: 3750, late: true })] });
    });

    it('Starter Kit sells once per account; a refund does not give it back', async () => {
      const me = await user();
      const first = await checkout(me, 's3_starter_kit');
      const session = stripe.paid(first.sessionId);
      await fulfil(session);
      expect(await claimRow(me.id)).toMatchObject({ status: 'granted' });
      expect(await offer(me.id, 's3_starter_kit')).toMatchObject({ claimed: true });
      const hash = await hashFor(me, 's3_starter_kit', US, BALL);
      await expect(realMoneyService.createCheckout(me, 's3_starter_kit', hash, { ...US, choice: BALL })).rejects.toMatchObject({ statusCode: 409, code: 'already_claimed' });
      stripe.refund(session.payment_intent as string);
      await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, session.payment_intent as string);
      expect((await purchase(first.sessionId)).status).toBe('refunded');
      expect(await offer(me.id, 's3_starter_kit')).toMatchObject({ claimed: true });
      // In the other tier too: the limit is per account, not per price.
      await expect(realMoneyService.createCheckout(me, 's3_starter_kit', await hashFor(me, 's3_starter_kit', GE, BALL), { ...GE, choice: BALL })).rejects.toMatchObject({ statusCode: 409, code: 'already_claimed' });
      expect(stripe.client.checkout.sessions.create).toHaveBeenCalledTimes(1);
      // Packs stay repeatable.
      await checkout(me, 's3_coins_8500');
      await checkout(me, 's3_coins_8500');
    });

    it('Season Set sells once per season (claim key season_set_s3), packs and the kit unaffected', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_season_set', GE);
      await settle(stripe.authorized(sessionId, 'BR'));
      expect(await claimRow(me.id, 'season_set_s3')).toMatchObject({ status: 'granted' });
      expect(await offer(me.id, 's3_season_set')).toMatchObject({ limit: 'season', claimed: true });
      await expect(realMoneyService.createCheckout(me, 's3_season_set', await hashFor(me, 's3_season_set'), { ...US })).rejects.toMatchObject({ statusCode: 409, code: 'already_claimed' });
      expect(await offer(me.id, 's3_starter_kit')).toMatchObject({ claimed: false });
    });

    it('a newer checkout takes the claim by expiring the older session; an expired one frees it', async () => {
      const me = await user();
      const first = await checkout(me, 's3_starter_kit');
      const second = await checkout(me, 's3_starter_kit');
      expect(stripe.sessions.get(first.sessionId)!.status).toBe('expired');
      expect((await purchase(first.sessionId)).status).toBe('failed');
      expect((await claimRow(me.id))!.purchase_id).toBe(stripe.sessions.get(second.sessionId)!.params.metadata!.purchaseId);
      await realMoneyService.closeUnpaidCheckout({ id: `evt_${randomUUID()}`, type: 'checkout.session.expired' }, { id: second.sessionId, metadata: {} });
      expect(await claimRow(me.id)).toBeNull();
      const third = await checkout(me, 's3_starter_kit');
      await fulfil(stripe.paid(third.sessionId));
      expect(await claimRow(me.id)).toMatchObject({ status: 'granted' });
    });

    it('an older session already paid (webhook not in yet) blocks a second one', async () => {
      const me = await user();
      const first = await checkout(me, 's3_starter_kit');
      stripe.sessions.get(first.sessionId)!.status = 'complete';
      await expect(realMoneyService.createCheckout(me, 's3_starter_kit', await hashFor(me, 's3_starter_kit', US, BALL), { ...US, choice: BALL })).rejects.toMatchObject({ statusCode: 409, code: 'already_claimed' });
      expect((await purchase(first.sessionId)).status).toBe('pending');
      expect(stripe.client.checkout.sessions.create).toHaveBeenCalledTimes(1);
    });

    it('an older checkout that may still be payable (lost Stripe response) blocks with checkout_open', async () => {
      const me = await user();
      const hash = await hashFor(me, 's3_starter_kit', US, BALL);
      const input = { ...US, choice: BALL };
      stripe.failCreate('StripeConnectionError', 2);
      await expect(realMoneyService.createCheckout(me, 's3_starter_kit', hash, input)).rejects.toMatchObject({ statusCode: 502 });
      expect(await claimRow(me.id)).toMatchObject({ status: 'reserved' });
      await expect(realMoneyService.createCheckout(me, 's3_starter_kit', hash, input)).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT', details: { reason: 'checkout_open' } });
    });

    it('two checkouts at once (double click) leave one payable session holding the claim', async () => {
      const me = await user();
      const hash = await hashFor(me, 's3_starter_kit', US, BALL);
      const input = { ...US, choice: BALL };
      const results = await Promise.allSettled([
        realMoneyService.createCheckout(me, 's3_starter_kit', hash, input),
        realMoneyService.createCheckout(me, 's3_starter_kit', hash, input),
      ]);
      for (const r of results) if (r.status === 'rejected') expect(r.reason?.statusCode).toBe(409);
      const pending = await db.sql<Array<{ id: string }>>`SELECT id FROM store_purchases WHERE user_id = ${me.id} AND status = 'pending'`;
      expect(pending).toHaveLength(1);
      expect(await claimRow(me.id)).toMatchObject({ status: 'reserved', purchase_id: pending[0].id });
      expect([...stripe.sessions.values()].filter((s) => s.status === 'open')).toHaveLength(1);
    });

    it('paid without its reservation (lost response) is delivered and uses the claim', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_starter_kit');
      await db.sql`UPDATE store_purchases SET status = 'failed' WHERE stripe_checkout_id = ${sessionId}`;
      await db.sql`DELETE FROM store_chest_claims WHERE user_id = ${me.id}`;
      await fulfil(stripe.paid(sessionId));
      expect(await claimRow(me.id)).toMatchObject({ status: 'granted' });
      expect(await offer(me.id, 's3_starter_kit')).toMatchObject({ claimed: true });
    });

    it('a bundle whose item went off sale is not sold; an off-sale option the buyer did not pick does not block it', async () => {
      const me = await user();
      const hash = await hashFor(me, 's3_season_set');
      const kitHash = await hashFor(me, 's3_starter_kit', US, 'zm_ball_waves22');
      await db.sql`UPDATE store_products SET is_active = false WHERE slug IN ('zm_cel_sky', 'zm_ball_aztec86')`;
      try {
        await expect(realMoneyService.createCheckout(me, 's3_season_set', hash, { ...US })).rejects.toMatchObject({ statusCode: 409, code: 'item_unavailable' });
        await realMoneyService.createCheckout(me, 's3_starter_kit', kitHash, { ...US, choice: 'zm_ball_waves22' });
      } finally {
        await db.sql`UPDATE store_products SET is_active = true WHERE slug IN ('zm_cel_sky', 'zm_ball_aztec86')`;
      }
    });

    it('a bundle with an earn-only item is not quoted or sold; an item that is both earned and sold is', async () => {
      const me = await user();
      const hash = await hashFor(me, 's3_season_set');
      await db.sql`UPDATE store_products SET metadata = metadata || '{"acquire":"earn"}' WHERE slug = 'zm_cel_sky'`;
      try {
        expect((await realMoneyService.listOffers(me.id, US)).offers.map((o) => o.slug)).not.toContain('s3_season_set');
        await expect(realMoneyService.createCheckout(me, 's3_season_set', hash, US)).rejects.toMatchObject({ statusCode: 409, code: 'earn_only' });
        await db.sql`UPDATE store_products SET metadata = metadata || '{"acquire":"both","buyVia":"season_set"}' WHERE slug = 'zm_cel_sky'`;
        await realMoneyService.createCheckout(me, 's3_season_set', await hashFor(me, 's3_season_set'), US);
      } finally {
        await db.sql`UPDATE store_products SET metadata = metadata - 'acquire' - 'buyVia' WHERE slug = 'zm_cel_sky'`;
      }
      expect(stripe.client.checkout.sessions.create).toHaveBeenCalledTimes(1);
    });

    it('an off-sale ball leaves the other two on offer', async () => {
      const me = await user();
      await db.sql`UPDATE store_products SET is_active = false WHERE slug = 'zm_ball_aztec86'`;
      try {
        const kit = await offer(me.id, 's3_starter_kit');
        expect(kit.choices!.map((c) => c.slug)).toEqual(['zm_ball_tricolour98', 'zm_ball_waves22']);
        expect(kit.quote.choice).toBe('zm_ball_tricolour98');
      } finally {
        await db.sql`UPDATE store_products SET is_active = true WHERE slug = 'zm_ball_aztec86'`;
      }
    });

    it('bundles are not for sale with coins', async () => {
      const me = await user(1_000_000);
      await expect(storeService.purchaseWithCoins(me.id, 's3_season_set')).rejects.toMatchObject({ statusCode: 400 });
    });
  });

  describe('refunds and disputes (reconciled against Stripe\'s current state)', () => {
    const event = (type: string) => ({ id: `evt_${randomUUID()}`, type });
    const reconcile = (pi: string, type = 'charge.refunded') => realMoneyService.reconcileReversals(event(type), pi);
    const paidBundle = async (startCoins: number, slug = 's3_starter_kit') => {
      const me = await user(startCoins);
      const { sessionId } = await checkout(me, slug);
      const session = stripe.paid(sessionId);
      await fulfil(session);
      return { me, sessionId, pi: session.payment_intent as string };
    };
    const wallet = async (userId: string) =>
      (await db.sql<Array<{ coins: number; coin_fraction_minor: number; coin_debt_minor: string }>>`
        SELECT coins, coin_fraction_minor, coin_debt_minor FROM users WHERE id = ${userId}`)[0];
    const debt = async (userId: string) => Number((await wallet(userId)).coin_debt_minor);

    it('a full refund takes back items and coins once; what was spent becomes a debt the next coins repay first', async () => {
      const { me, sessionId, pi } = await paidBundle(0, 's3_season_set');
      expect(await coins(me.id)).toBe(3000);
      await setCoins(me.id, 1000);
      stripe.refund(pi);
      const refund = event('charge.refunded');
      expect(await realMoneyService.reconcileReversals(refund, pi)).toBe('applied');
      expect(await realMoneyService.reconcileReversals(refund, pi)).toBe('duplicate');
      expect(await reconcile(pi, 'refund.updated')).toBe('unchanged');
      expect(await coins(me.id)).toBe(0);
      expect(await qty(me.id, 'zm_cel_sky')).toBe(0);
      expect(await qty(me.id, 'zm_ball_season3')).toBe(0);
      expect(await debt(me.id)).toBe(200000);
      expect(await purchase(sessionId)).toMatchObject({ status: 'refunded', clawback: expect.objectContaining({ full: true, owedMinor: 300000, debtMinor: 200000, coinsTaken: 1000 }) });
      // Coins gained later (earned or bought) repay the debt first; the balance moves only once it is cleared.
      await db.sql`UPDATE users SET coins = coins + 1500 WHERE id = ${me.id}`;
      expect(await wallet(me.id)).toMatchObject({ coins: 0, coin_debt_minor: '50000' });
      await db.sql`UPDATE users SET coins = coins + 600 WHERE id = ${me.id}`;
      expect(await wallet(me.id)).toMatchObject({ coins: 100, coin_debt_minor: '0' });
      const ledger = await db.sql<Array<{ amount_minor: string; reason: string }>>`
        SELECT amount_minor, reason FROM store_coin_debts WHERE user_id = ${me.id} ORDER BY created_at, amount_minor DESC`;
      expect(ledger.map((r) => [Number(r.amount_minor), r.reason])).toEqual([[200000, 'reversal'], [-150000, 'repaid'], [-50000, 'repaid']]);
    });

    it('a partial refund takes back that share of the coins; refunds adding up to the whole take the items too', async () => {
      const { me, sessionId, pi } = await paidBundle(0);
      expect(await coins(me.id)).toBe(5000);
      stripe.refund(pi, 100);
      expect(await reconcile(pi)).toBe('applied');
      // 100 of 199 cents: floor(500,000 × 100 / 199) minor units back.
      const share = Math.floor((500000 * 100) / 199);
      expect(await wallet(me.id)).toMatchObject({ coins: Math.floor((500000 - share) / 100), coin_fraction_minor: (500000 - share) % 100 });
      expect(await qty(me.id, BALL)).toBe(1);
      expect((await purchase(sessionId)).status).toBe('completed');
      stripe.refund(pi, 99);
      expect(await reconcile(pi)).toBe('applied');
      expect(await wallet(me.id)).toMatchObject({ coins: 0, coin_fraction_minor: 0, coin_debt_minor: '0' });
      expect(await qty(me.id, BALL)).toBe(0);
      expect(await qty(me.id, 'profile_frame_kickabout')).toBe(0);
      expect((await purchase(sessionId)).status).toBe('refunded');
    });

    it('out of order: a failed refund seen first, then the older charge.refunded snapshot, changes nothing', async () => {
      const { me, pi } = await paidBundle(0);
      stripe.refund(pi, undefined, 'failed');
      expect(await reconcile(pi, 'refund.failed')).toBe('unchanged');
      expect(await reconcile(pi, 'charge.refunded')).toBe('unchanged');
      expect(await coins(me.id)).toBe(5000);
      expect(await qty(me.id, BALL)).toBe(1);
    });

    it('one failed partial refund gives back only its own share (refund ids correlated, not just the payment)', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500');
      const session = stripe.paid(sessionId);
      await fulfil(session);
      const pi = session.payment_intent as string;
      stripe.refund(pi, 200);
      const second = stripe.refund(pi, 299);
      await reconcile(pi);
      expect(await coins(me.id)).toBe(0);
      second.status = 'failed';
      expect(await reconcile(pi, 'refund.failed')).toBe('applied');
      const owed = Math.floor((850000 * 200) / 499);
      expect(await wallet(me.id)).toMatchObject({ coins: Math.floor((850000 - owed) / 100), coin_fraction_minor: (850000 - owed) % 100 });
      expect(await purchase(sessionId)).toMatchObject({ status: 'completed', clawback: expect.objectContaining({ refundIds: [expect.any(String)], refundedCents: 200, owedMinor: owed }) });
    });

    it('a refund that later fails is undone: its debt cancelled first, then coins and items (a cosmetic owned again → its coins)', async () => {
      const { me, pi } = await paidBundle(0);
      await setCoins(me.id, 1000);
      const refund = stripe.refund(pi);
      await reconcile(pi);
      expect(await coins(me.id)).toBe(0);
      expect(await debt(me.id)).toBe(400000);
      await grant(me.id, BALL);
      refund.status = 'failed';
      expect(await reconcile(pi, 'charge.refund.updated')).toBe('applied');
      expect(await debt(me.id)).toBe(0);
      expect(await qty(me.id, BALL)).toBe(1);
      expect(await qty(me.id, 'profile_frame_kickabout')).toBe(1);
      expect(await coins(me.id)).toBe(1000 + 2250);
    });

    it('a dispute takes it back and the dispute won gives back exactly what was taken', async () => {
      const { me, sessionId, pi } = await paidBundle(500);
      const dispute = stripe.dispute(pi);
      await reconcile(pi, 'charge.dispute.created');
      expect(await coins(me.id)).toBe(500);
      expect(await qty(me.id, BALL)).toBe(0);
      expect(await qty(me.id, 'profile_frame_kickabout')).toBe(0);
      dispute.status = 'won';
      expect(await reconcile(pi, 'charge.dispute.closed')).toBe('applied');
      expect(await coins(me.id)).toBe(5500);
      expect(await qty(me.id, BALL)).toBe(1);
      expect((await purchase(sessionId)).status).toBe('completed');
    });

    it('a dispute already won, or an inquiry, takes nothing', async () => {
      const { me, pi } = await paidBundle(0);
      stripe.dispute(pi, 'won');
      stripe.dispute(pi, 'warning_needs_response');
      expect(await reconcile(pi, 'charge.dispute.created')).toBe('unchanged');
      expect(await coins(me.id)).toBe(5000);
    });

    it('a full refund after a dispute claw-back means a later win gives nothing back', async () => {
      const { me, pi } = await paidBundle(0);
      const dispute = stripe.dispute(pi);
      await reconcile(pi, 'charge.dispute.created');
      stripe.refund(pi);
      await reconcile(pi);
      dispute.status = 'won';
      expect(await reconcile(pi, 'charge.dispute.closed')).toBe('unchanged');
      expect(await coins(me.id)).toBe(0);
      expect(await qty(me.id, BALL)).toBe(0);
    });

    it('an older Stripe read never overwrites a newer one', async () => {
      const { me, sessionId, pi } = await paidBundle(0);
      await reconcile(pi);
      const id = (await purchase(sessionId)).id;
      // A newer read (database clock, µs) already applied: this one is re-read, still older, and never applied.
      await db.sql`UPDATE store_purchases SET clawback = jsonb_set(clawback, '{readAt}', ${db.sql.json(8_000_000_000_000_000)}) WHERE id = ${id}`;
      stripe.refund(pi);
      await expect(reconcile(pi)).rejects.toMatchObject({ statusCode: 409 });
      expect(stripe.client.paymentIntents.retrieve).toHaveBeenCalledTimes(2 + 3);
      expect(await coins(me.id)).toBe(5000);
    });

    it('a refund never takes an item the member also earned (an earn receipt), only what it paid for', async () => {
      const { me, pi } = await paidBundle(0, 's3_season_set');
      await db.sql`INSERT INTO item_grant_receipts (user_id, product_id, source_ref) SELECT ${me.id}, id, 'grant:test' FROM store_products WHERE slug = 'zm_cel_sky'`;
      stripe.refund(pi);
      await reconcile(pi);
      expect(await qty(me.id, 'zm_cel_sky')).toBe(1);
      expect(await qty(me.id, 'zm_ball_season3')).toBe(0);
      expect((await db.sql<Array<{ clawback: { itemsRetained: string[] } }>>`SELECT clawback FROM store_purchases WHERE stripe_payment_intent = ${pi}`)[0].clawback.itemsRetained).toEqual(['zm_cel_sky']);
    });

    it('claws back fractional coins in minor units', async () => {
      const { me, pi } = await paidBundle(0);
      await db.sql`UPDATE users SET coins = 2, coin_fraction_minor = 75 WHERE id = ${me.id}`;
      stripe.refund(pi);
      await reconcile(pi);
      expect(await wallet(me.id)).toMatchObject({ coins: 0, coin_fraction_minor: 0, coin_debt_minor: String(500000 - 275) });
    });

    it('a reversal that arrives before its purchase is fulfilled is retried, not dropped', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500');
      const session = stripe.paid(sessionId);
      const pi = session.payment_intent as string;
      stripe.refund(pi);
      const refund = event('charge.refunded');
      await expect(realMoneyService.reconcileReversals(refund, pi)).rejects.toMatchObject({ statusCode: 409 });
      await fulfil(session);
      expect(await realMoneyService.reconcileReversals(refund, pi)).toBe('applied');
      expect(await coins(me.id)).toBe(0);
    });
  });

  describe('Codex 12-01 store findings', () => {
    it('#7 a payment Stripe did not fully receive (partial capture, other currency) grants nothing', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500');
      const session = stripe.paid(sessionId);
      const intent = stripe.intents.get(session.payment_intent as string)!;
      intent.received = 300;
      await expect(fulfil(session)).rejects.toBeDefined();
      intent.received = 499;
      intent.currency = 'eur';
      await expect(fulfil(session)).rejects.toBeDefined();
      await expect(storeService.fulfillCheckout(session.id, session.payment_intent as string, { id: `evt_${randomUUID()}`, type: 'checkout.session.completed', session })).rejects.toBeDefined();
      expect(await coins(me.id)).toBe(0);
      intent.currency = 'usd';
      await fulfil(session);
      expect(await coins(me.id)).toBe(8500);
    });

    it('#8 the older session is expired with no row locked, and the claim is re-checked afterwards', async () => {
      const me = await user();
      const first = await checkout(me, 's3_starter_kit');
      const locked: string[] = [];
      const expire = stripe.client.checkout.sessions.expire.getMockImplementation()!;
      stripe.client.checkout.sessions.expire.mockImplementationOnce(async (id: string) => {
        for (const [what, query] of [
          ['wallet', db.sql`SELECT 1 FROM users WHERE id = ${me.id} FOR UPDATE NOWAIT`],
          ['claim', db.sql`SELECT 1 FROM store_chest_claims WHERE user_id = ${me.id} FOR UPDATE NOWAIT`],
          ['purchase', db.sql`SELECT 1 FROM store_purchases WHERE stripe_checkout_id = ${first.sessionId} FOR UPDATE NOWAIT`],
        ] as const) await query.catch(() => locked.push(what));
        return expire(id);
      });
      const second = await checkout(me, 's3_starter_kit');
      expect(locked).toEqual([]);
      expect((await purchase(first.sessionId)).status).toBe('failed');
      expect((await claimRow(me.id))!.purchase_id).toBe(stripe.sessions.get(second.sessionId)!.params.metadata!.purchaseId);
    });

    it('#8 the older checkout paid while Stripe was answering: it keeps the claim', async () => {
      const me = await user();
      const first = await checkout(me, 's3_starter_kit');
      stripe.client.checkout.sessions.expire.mockImplementationOnce(async () => {
        await fulfil(stripe.paid(first.sessionId));
        throw new Error('cannot expire complete');
      });
      await expect(realMoneyService.createCheckout(me, 's3_starter_kit', await hashFor(me, 's3_starter_kit', US, BALL), { ...US, choice: BALL })).rejects.toMatchObject({ code: 'already_claimed' });
      expect(await claimRow(me.id)).toMatchObject({ status: 'granted', purchase_id: (await purchase(first.sessionId)).id });
      expect(stripe.client.checkout.sessions.create).toHaveBeenCalledTimes(1);
    });

    it('#1 attaching the session id fails: no URL is handed out, the session is expired, the claim freed', async () => {
      const { realMoneyRepo } = await import('../../src/modules/store/real-money.repo.js');
      const me = await user();
      const spy = vi.spyOn(realMoneyRepo, 'setCheckoutIdInTx').mockRejectedValueOnce(new Error('db hiccup'));
      try {
        await expect(checkout(me, 's3_starter_kit')).rejects.toMatchObject({ statusCode: 502 });
      } finally {
        spy.mockRestore();
      }
      expect([...stripe.sessions.values()].map((s) => s.status)).toEqual(['expired']);
      expect((await db.sql<Array<{ status: string }>>`SELECT status FROM store_purchases WHERE user_id = ${me.id}`).map((r) => r.status)).toEqual(['failed']);
      expect(await claimRow(me.id)).toBeNull();
      await checkout(me, 's3_starter_kit');
    });

    it('#1 a once-only bundle paid twice grants once; the second payment grants nothing and is refunded', async () => {
      const me = await user();
      const first = await checkout(me, 's3_starter_kit');
      // The old race: the first purchase lost its session id and was given up after the hold; a second took the claim.
      await db.sql`UPDATE store_purchases SET stripe_checkout_id = NULL, created_at = now() - interval '2 hours' WHERE stripe_checkout_id = ${first.sessionId}`;
      const second = await checkout(me, 's3_starter_kit');
      await fulfil(stripe.paid(second.sessionId));
      expect(await coins(me.id)).toBe(5000);
      const late = stripe.paid(first.sessionId);
      await fulfil(late);
      expect(await coins(me.id)).toBe(5000);
      expect(await qty(me.id, BALL)).toBe(1);
      const row = await purchase(first.sessionId);
      expect(row.grant_result).toMatchObject({ totalCoins: 0, items: [], duplicateOf: (await purchase(second.sessionId)).id });
      expect(stripe.client.refunds.create).toHaveBeenCalledWith(expect.objectContaining({ payment_intent: late.payment_intent, reason: 'duplicate' }), { idempotencyKey: `qb-refund-owed-${row.id}-0` });
      expect(row.clawback).toMatchObject({ duplicateRefundId: expect.any(String) });
      // Its refund event changes nothing else; the claim stays with the first payment that was granted.
      await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, late.payment_intent as string);
      expect((await purchase(first.sessionId)).status).toBe('refunded');
      expect(await coins(me.id)).toBe(5000);
      expect(await claimRow(me.id)).toMatchObject({ status: 'granted', purchase_id: (await purchase(second.sessionId)).id });
    });

    it('round 2: a cosmetic bought again after a won dispute is never taken by a later refund; its paid-out coins are', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_starter_kit');
      const session = stripe.paid(sessionId);
      await fulfil(session);
      const pi = session.payment_intent as string;
      const dispute = stripe.dispute(pi);
      await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.dispute.created' }, pi);
      expect(await qty(me.id, BALL)).toBe(0);
      await grant(me.id, BALL); // bought again for coins meanwhile
      dispute.status = 'won';
      await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.dispute.closed' }, pi);
      expect(await coins(me.id)).toBe(5000 + 2250);
      stripe.refund(pi);
      await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, pi);
      expect(await qty(me.id, BALL)).toBe(1);
      expect(await qty(me.id, 'profile_frame_kickabout')).toBe(0);
      expect(await coins(me.id)).toBe(0);
    });

    it('round 2: more than one page of refunds is counted (auto-pagination)', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500');
      const session = stripe.paid(sessionId);
      await fulfil(session);
      const pi = session.payment_intent as string;
      for (let i = 0; i < 100; i += 1) stripe.refund(pi, 4);
      stripe.refund(pi, 99);
      expect(stripe.refunds.get(pi)).toHaveLength(101);
      await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, pi);
      expect((await purchase(sessionId)).status).toBe('refunded');
      expect(await coins(me.id)).toBe(0);
    });

    it('round 2: a refund or dispute in another currency is never guessed as the whole payment', async () => {
      const { me, pi } = await (async () => {
        const u = await user();
        const { sessionId } = await checkout(u, 's3_starter_kit');
        const session = stripe.paid(sessionId);
        await fulfil(session);
        return { me: u, pi: session.payment_intent as string };
      })();
      stripe.dispute(pi, 'needs_response', 50).currency = 'eur';
      expect(await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.dispute.created' }, pi)).toBe('unchanged');
      expect(await qty(me.id, BALL)).toBe(1);
      expect(await coins(me.id)).toBe(5000);
    });

    it('round 2: two replacements at once never expire the URL the other one just handed out', async () => {
      const me = await user();
      const first = await checkout(me, 's3_starter_kit');
      const expire = stripe.client.checkout.sessions.expire.getMockImplementation()!;
      let second: Awaited<ReturnType<typeof checkout>> | null = null;
      // While this request waits on Stripe, another one replaces the same older checkout and hands out its URL.
      stripe.client.checkout.sessions.expire.mockImplementationOnce(async (id: string) => {
        const result = await expire(id);
        second = await checkout(me, 's3_starter_kit');
        return result;
      });
      await expect(realMoneyService.createCheckout(me, 's3_starter_kit', await hashFor(me, 's3_starter_kit', US, BALL), { ...US, choice: BALL }))
        .rejects.toMatchObject({ statusCode: 409, details: { reason: 'checkout_open' } });
      expect(stripe.sessions.get(second!.sessionId)!.status).toBe('open');
      expect((await claimRow(me.id))!.purchase_id).toBe((await purchase(second!.sessionId)).id);
      expect(stripe.sessions.get(first.sessionId)!.status).toBe('expired');
    });

    it('round 2: a failed duplicate refund is retried under a new key until Stripe shows it refunded', async () => {
      const { reconcileStalePurchases, setReconcileStripeClientForTests } = await import('../../src/modules/store/real-money.reconcile.js');
      setReconcileStripeClientForTests({ checkout: { sessions: { retrieve: (id: string) => stripe.client.checkout.sessions.retrieve(id) } } } as never);
      const me = await user();
      const first = await checkout(me, 's3_starter_kit');
      await db.sql`UPDATE store_purchases SET stripe_checkout_id = NULL, created_at = now() - interval '2 hours' WHERE stripe_checkout_id = ${first.sessionId}`;
      const second = await checkout(me, 's3_starter_kit');
      await fulfil(stripe.paid(second.sessionId));
      const late = stripe.paid(first.sessionId);
      await fulfil(late);
      const pi = late.payment_intent as string;
      const id = (await purchase(first.sessionId)).id;
      expect((await purchase(first.sessionId)).status).toBe('refunded');
      stripe.refunds.get(pi)![0]!.status = 'failed';
      await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'refund.failed' }, pi);
      expect((await purchase(first.sessionId)).status).toBe('completed');
      await reconcileStalePurchases({ olderThanMs: 0, retryAfterMs: 0, limit: 500 });
      expect(stripe.client.refunds.create).toHaveBeenLastCalledWith(expect.objectContaining({ payment_intent: pi }), { idempotencyKey: `qb-refund-owed-${id}-1` });
      expect((await purchase(first.sessionId)).status).toBe('refunded');
      expect(await coins(me.id)).toBe(5000);
    });

    it('round 3: the reconciler grants nothing when it cannot read refunds first; the row stays pending and is retried', async () => {
      const { reconcileStalePurchases, setReconcileStripeClientForTests } = await import('../../src/modules/store/real-money.reconcile.js');
      setReconcileStripeClientForTests({ checkout: { sessions: { retrieve: (id: string) => stripe.client.checkout.sessions.retrieve(id) } } } as never);
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500');
      stripe.paid(sessionId);
      const list = stripe.client.refunds.list.getMockImplementation()!;
      stripe.client.refunds.list.mockImplementationOnce(() => { throw new Error('stripe timeout'); });
      const id = (await purchase(sessionId)).id;
      expect((await reconcileStalePurchases({ olderThanMs: 0, retryAfterMs: 0, limit: 500 })).get(id)).toBe('error');
      expect((await purchase(sessionId)).status).toBe('pending');
      stripe.client.refunds.list.mockImplementation(list);
      expect((await reconcileStalePurchases({ olderThanMs: 0, retryAfterMs: 0, limit: 500 })).get(id)).toBe('fulfilled');
      expect(await coins(me.id)).toBe(8500);
    });

    it('round 3: a qualifying card captured by hand for less than the quote is refunded and failed, never left pending', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500', GE);
      const session = stripe.authorized(sessionId, 'BR');
      const intent = stripe.intents.get(session.payment_intent as string)!;
      intent.status = 'succeeded';
      intent.received = 100;
      expect(await settle(session)).toBeNull();
      expect(await purchase(sessionId)).toMatchObject({ status: 'failed', tier_check: { outcome: 'refunded', reason: 'quote_mismatch' } });
      expect(stripe.refunds.get(session.payment_intent as string)!.reduce((sum, r) => sum + r.amount, 0)).toBe(100);
      expect(await coins(me.id)).toBe(0);
    });

    it('round 3: a refund owed whose failure webhook never came is caught by the reconciler and refunded again', async () => {
      const { reconcileStalePurchases, setReconcileStripeClientForTests } = await import('../../src/modules/store/real-money.reconcile.js');
      setReconcileStripeClientForTests({ checkout: { sessions: { retrieve: (id: string) => stripe.client.checkout.sessions.retrieve(id) } } } as never);
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500', GE);
      const session = stripe.authorized(sessionId, 'DE');
      const intent = stripe.intents.get(session.payment_intent as string)!;
      intent.status = 'succeeded';
      intent.received = intent.amount;
      await settle(session);
      const pi = session.payment_intent as string;
      stripe.refunds.get(pi)![0]!.status = 'failed'; // no webhook
      await reconcileStalePurchases({ olderThanMs: 0, retryAfterMs: 0, limit: 500 });
      expect(stripe.refunds.get(pi)!.map((r) => r.status)).toEqual(['failed', 'succeeded']);
      await reconcileStalePurchases({ olderThanMs: 0, retryAfterMs: 0, limit: 500 });
      expect(stripe.refunds.get(pi)).toHaveLength(2);
    });

    it('round 3: a read still older after re-reading fails the event, so Stripe delivers it again', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500');
      const session = stripe.paid(sessionId);
      await fulfil(session);
      const pi = session.payment_intent as string;
      stripe.refund(pi, 100);
      await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, pi);
      await db.sql`UPDATE store_purchases SET clawback = jsonb_set(clawback, '{readAt}', ${db.sql.json(8_000_000_000_000_000)}) WHERE stripe_checkout_id = ${sessionId}`;
      await expect(realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'refund.failed' }, pi)).rejects.toMatchObject({ statusCode: 409 });
      expect(await coins(me.id)).toBe(Math.floor((850000 - Math.floor((850000 * 100) / 499)) / 100));
    });

    it('round 3: a misconfigured option (another bundle\'s exclusive item) blocks only itself', async () => {
      const me = await user();
      const [row] = await db.sql<Array<{ metadata: Record<string, unknown> }>>`SELECT metadata FROM store_products WHERE slug = 's3_starter_kit'`;
      const original = row!.metadata;
      await db.sql`UPDATE store_products SET metadata = jsonb_set(metadata, '{choice,options}', '["zm_ball_aztec86","zm_ball_tricolour98","zm_ball_season3"]') WHERE slug = 's3_starter_kit'`;
      try {
        const kit = await offer(me.id, 's3_starter_kit');
        expect(kit.choices!.map((c) => c.slug)).toEqual(['zm_ball_aztec86', 'zm_ball_tricolour98']);
      } finally {
        await db.sql`UPDATE store_products SET metadata = ${db.sql.json(original as never)} WHERE slug = 's3_starter_kit'`;
      }
    });

    it('round 2: an item sold only through one bundle (buyVia) is refused in any other bundle', async () => {
      const slug = `s3_test_${randomUUID().slice(0, 8)}`;
      await db.sql`INSERT INTO store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
        VALUES (${slug}, 'chest', '{"en":"Other"}', '{}', 499, 'usd', ${db.sql.json({ season: 3, chestId: 'other_box', coins: 1, reducedPriceCents: 299, contents: [{ slug: 'zm_ball_season3', quantity: 1 }] })}, true, 9999)`;
      try {
        const me = await user();
        expect((await realMoneyService.listOffers(me.id, US)).offers.map((o) => o.slug)).not.toContain(slug);
        expect((await realMoneyService.listOffers(me.id, US)).offers.map((o) => o.slug)).toContain('s3_season_set');
        expect((await db.sql<Array<{ is_active: boolean }>>`SELECT is_active FROM store_products WHERE slug = 'zm_ball_season3'`)[0]!.is_active).toBe(false);
      } finally {
        await db.sql`DELETE FROM store_products WHERE slug = ${slug}`;
      }
    });

    it('round 2: an option off sale is left out of the offer\'s contents and its store value', async () => {
      const me = await user();
      await db.sql`UPDATE store_products SET is_active = false WHERE slug = 'zm_ball_aztec86'`;
      try {
        const kit = await offer(me.id, 's3_starter_kit');
        expect(kit.contents!.map((line) => line.slug)).not.toContain('zm_ball_aztec86');
      } finally {
        await db.sql`UPDATE store_products SET is_active = true WHERE slug = 'zm_ball_aztec86'`;
      }
    });

    it('round 2: the reconciler applies refunds made before a late fulfilment', async () => {
      const { reconcileStalePurchases, setReconcileStripeClientForTests } = await import('../../src/modules/store/real-money.reconcile.js');
      setReconcileStripeClientForTests({ checkout: { sessions: { retrieve: (id: string) => stripe.client.checkout.sessions.retrieve(id) } } } as never);
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500');
      const session = stripe.paid(sessionId);
      stripe.refund(session.payment_intent as string);
      await reconcileStalePurchases({ olderThanMs: 0, retryAfterMs: 0, limit: 500 });
      expect((await purchase(sessionId)).status).toBe('refunded');
      expect(await coins(me.id)).toBe(0);
    });

    it('#2 each bundle offer carries how to draw its lines, the Season Set ball included', async () => {
      const me = await user();
      const set = await offer(me.id, 's3_season_set');
      expect(set.contents).toEqual([
        expect.objectContaining({ slug: 'zm_ball_season3', line: 'fixed', type: 'cosmetic', game: 'zone_match', slot: 'ball', itemId: 'season3', rarity: 'legendary', name: expect.objectContaining({ en: 'Season 3 Ball' }) }),
        expect.objectContaining({ slug: 'zm_cel_sky', line: 'fixed', slot: 'celebration' }),
      ]);
      expect((await storeService.listProducts()).items.some((p) => p.slug === 'zm_ball_season3')).toBe(false);
      const kit = await offer(me.id, 's3_starter_kit');
      expect(kit.contents!.map((line) => [line.slug, line.line])).toEqual([
        ['profile_frame_kickabout', 'fixed'], ['zm_ball_aztec86', 'option'], ['zm_ball_tricolour98', 'option'], ['zm_ball_waves22', 'option'],
      ]);
      expect((await offer(me.id, 's3_coins_8500')).contents).toBeNull();
    });
  });

  describe('#6 reconciler: checkouts whose webhook never came', () => {
    let reconcileStalePurchases: typeof import('../../src/modules/store/real-money.reconcile.js')['reconcileStalePurchases'];
    beforeAll(async () => {
      const mod = await import('../../src/modules/store/real-money.reconcile.js');
      reconcileStalePurchases = mod.reconcileStalePurchases;
      mod.setReconcileStripeClientForTests({ checkout: { sessions: { retrieve: (id: string) => stripe.client.checkout.sessions.retrieve(id) } } } as never);
    });
    const run = async () => reconcileStalePurchases({ olderThanMs: 0, retryAfterMs: 0, limit: 500 });
    const idOf = async (sessionId: string) => (await purchase(sessionId)).id;

    it('a paid standard-tier checkout is fulfilled by the same path, once', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_starter_kit');
      stripe.paid(sessionId);
      expect((await run()).get(await idOf(sessionId))).toBe('fulfilled');
      expect(await coins(me.id)).toBe(5000);
      expect(await claimRow(me.id)).toMatchObject({ status: 'granted' });
      expect((await run()).has(await idOf(sessionId))).toBe(false);
      await fulfil(stripe.paid(sessionId));
      expect(await coins(me.id)).toBe(5000);
    });

    it('a reduced-tier hold is captured for a reduced-tier card, voided otherwise', async () => {
      const me = await user();
      const ok = await checkout(me, 's3_coins_8500', GE);
      stripe.authorized(ok.sessionId, 'BR');
      const no = await checkout(me, 's3_coins_18000', GE);
      stripe.authorized(no.sessionId, 'DE');
      const outcomes = await run();
      expect(outcomes.get(await idOf(ok.sessionId))).toBe('fulfilled');
      expect(outcomes.get(await idOf(no.sessionId))).toBe('voided');
      expect(await coins(me.id)).toBe(8500);
    });

    it('an expired session closes and frees the claim; an open one is left; a session-less one is freed after the hold', async () => {
      const me = await user();
      const expired = await checkout(me, 's3_starter_kit');
      stripe.sessions.get(expired.sessionId)!.status = 'expired';
      const open = await checkout(me, 's3_coins_8500');
      const outcomes = await run();
      expect(outcomes.get(await idOf(expired.sessionId))).toBe('closed');
      expect(outcomes.get(await idOf(open.sessionId))).toBe('open');
      expect(await claimRow(me.id)).toBeNull();

      const other = await user();
      const lost = await checkout(other, 's3_starter_kit');
      const id = await idOf(lost.sessionId);
      await db.sql`UPDATE store_purchases SET stripe_checkout_id = NULL WHERE id = ${id}`;
      expect((await run()).get(id)).toBe('kept');
      await db.sql`UPDATE store_purchases SET created_at = now() - interval '2 hours' WHERE id = ${id}`;
      expect((await run()).get(id)).toBe('released');
      expect(await claimRow(other.id)).toBeNull();
    });
  });
  describe('Season Pass (owner 12-03: every Season Road item now, once per season)', () => {
    const PASS = 's3_season_pass';
    const ROAD_BALL = 'zm_ball_season3_road';
    let extra = '';
    const event = (type: string) => ({ id: `evt_${randomUUID()}`, type });
    const roadSlugs = async () => (await db.sql<Array<{ slug: string }>>`
      SELECT slug FROM store_products WHERE type = 'cosmetic' AND metadata->'earn'->>'source' = 'road' AND metadata->'earn'->>'season' = '3' ORDER BY slug`).map((r) => r.slug);
    const earnByLevel = async (userId: string, level: number) => {
      const { grantRoadItemsForLevelInTx } = await import('../../src/modules/items/items.grants.js');
      return db.sql.begin((tx) => grantRoadItemsForLevelInTx(tx as never, userId, 3, level)) as Promise<string[]>;
    };
    const passCheckout = async (u: Buyer, pricing: { country: string | null; standard?: boolean } = US) => checkout(u, PASS, pricing);
    /** Road items of Season 3 up to this level (the catalogue's, the test's extra included), sorted. */
    const roadUpTo = async (level: number) => (await db.sql<Array<{ slug: string }>>`
      SELECT slug FROM store_products WHERE type = 'cosmetic' AND metadata->'earn'->>'source' = 'road' AND metadata->'earn'->>'season' = '3'
        AND metadata->>'acquire' = 'earn' AND (metadata->'earn'->>'level')::int <= ${level} ORDER BY slug`).map((r) => r.slug);

    const flags = config as unknown as { SEASON3_ROAD_ENABLED: boolean; SEASON3_REWARDS_ENABLED: boolean };
    const flagsWere = { road: flags.SEASON3_ROAD_ENABLED, rewards: flags.SEASON3_REWARDS_ENABLED };
    /** The Road live (Road, Rewards, Items on): the pass covers the Road's launch items too. */
    const roadLive = (on: boolean) => {
      flags.SEASON3_ROAD_ENABLED = on;
      flags.SEASON3_REWARDS_ENABLED = on;
    };
    beforeEach(() => roadLive(true));

    it('excludes the Season Pass from both cash catalogues and rejects direct Stripe checkout', async () => {
      oldCatalogue.enabled = false;
      const me = await user();
      expect((await realMoneyService.listOffers(me.id)).offers.some(o => o.slug === PASS)).toBe(false);
      expect((await storeService.listProducts()).items.some(o => o.slug === PASS)).toBe(false);
      await expect(realMoneyService.createCheckout(me, PASS, 'old-quote')).rejects.toMatchObject({ statusCode: 404 });
    });
    afterAll(() => {
      flags.SEASON3_ROAD_ENABLED = flagsWere.road;
      flags.SEASON3_REWARDS_ENABLED = flagsWere.rewards;
    });

    beforeAll(async () => {
      const { resetEarnCachesForTests } = await import('../../src/modules/items/items.grants.js');
      extra = `zm_test_road_${randomUUID().slice(0, 8)}`;
      await db.sql`INSERT INTO store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
        VALUES (${extra}, 'cosmetic', '{"en":"Test Road Ball"}', '{}', 3000, 'coins',
          ${db.sql.json({ game: 'zone_match', slot: 'ball', itemId: 'season3-road', rarity: 'rare', acquire: 'earn', season: 3, earn: { source: 'road', level: 10, season: 3, store: true } })}, false, 9998)`;
      resetEarnCachesForTests();
    });
    afterAll(async () => {
      const { resetEarnCachesForTests } = await import('../../src/modules/items/items.grants.js');
      await db.sql`DELETE FROM item_grant_receipts WHERE product_id IN (SELECT id FROM store_products WHERE slug = ${extra})`;
      await db.sql`DELETE FROM user_inventory WHERE product_id IN (SELECT id FROM store_products WHERE slug = ${extra})`;
      await db.sql`DELETE FROM store_products WHERE slug = ${extra}`;
      resetEarnCachesForTests();
    });

    it('is offered at the placeholder price from config, lists every Road item, has no coins, pick or store value', async () => {
      const me = await user();
      const us = await offer(me.id, PASS);
      const road = await roadSlugs();
      expect(road).toContain(extra);
      expect(us).toMatchObject({ limit: 'season', claimed: false, claimRefunded: false, storeValue: null, choices: null, standardPriceCents: 799 });
      expect(us.quote).toMatchObject({ kind: 'season_pass', priceCents: 799, coins: 0, totalCoins: 0, converted: [] });
      expect(us.quote.items.map((i) => i.slug).sort()).toEqual(road);
      expect(us.contents!.map((c) => c.slug).sort()).toEqual(road);
      expect((await offer(me.id, PASS, GE)).quote.priceCents).toBe(449);
      const before = config.SEASON_PASS_PRICE_CENTS;
      config.SEASON_PASS_PRICE_CENTS = 999;
      try {
        expect((await offer(me.id, PASS)).quote.priceCents).toBe(999);
      } finally {
        config.SEASON_PASS_PRICE_CENTS = before;
      }
    });

    it('grants every Road item once, uses the per-season claim and returns to the Road page', async () => {
      const me = await user(100);
      const { sessionId } = await passCheckout(me);
      const params = stripe.sessions.get(sessionId)!.params;
      expect(new URL(params.success_url!.replace('{CHECKOUT_SESSION_ID}', 'x')).pathname).toBe('/store/road');
      expect(new URL(params.cancel_url!).pathname).toBe('/store/road');
      const session = stripe.paid(sessionId);
      await fulfil(session);
      await fulfil(session);
      for (const slug of await roadSlugs()) expect(await qty(me.id, slug)).toBe(1);
      expect(await coins(me.id)).toBe(100);
      expect(await claimRow(me.id, 'season_pass_s3')).toMatchObject({ status: 'granted' });
      expect(await purchase(sessionId)).toMatchObject({ status: 'completed' });
      expect(await offer(me.id, PASS)).toMatchObject({ claimed: true, claimRefunded: false });
      await expect(passCheckout(me)).rejects.toMatchObject({ code: 'already_claimed' });
      // The Season Set is its own once-per-season product.
      expect((await offer(me.id, 's3_season_set')).claimed).toBe(false);
    });

    it('idempotent: an item already earned by level is not quoted or granted again, and never paid as coins', async () => {
      const me = await user();
      expect((await earnByLevel(me.id, 10)).sort()).toEqual(await roadUpTo(10));
      const { sessionId, quote } = await passCheckout(me);
      expect(quote.items.map((i) => i.slug)).not.toContain(extra);
      await fulfil(stripe.paid(sessionId));
      expect(await qty(me.id, extra)).toBe(1);
      expect(await qty(me.id, ROAD_BALL)).toBe(1);
      expect(await coins(me.id)).toBe(0);
    });

    it('an item earned between the quote and the payment is skipped (no second copy, no coins)', async () => {
      const me = await user();
      const { sessionId } = await passCheckout(me);
      await earnByLevel(me.id, 10);
      await fulfil(stripe.paid(sessionId));
      expect(await qty(me.id, extra)).toBe(1);
      expect(await coins(me.id)).toBe(0);
      expect((await purchase(sessionId)).grant_result).toMatchObject({ skipped: expect.arrayContaining([extra]), converted: [], totalCoins: 0 });
      expect(((await purchase(sessionId)).grant_result as { skipped: string[] }).skipped.sort()).toEqual(await roadUpTo(10));
    });

    it('Codex: everything earned before the payment landed: nothing granted, the charge refunded, the claim freed', async () => {
      const me = await user();
      const { sessionId } = await passCheckout(me);
      await earnByLevel(me.id, 50);
      const session = stripe.paid(sessionId);
      await fulfil(session);
      expect(await claimRow(me.id, 'season_pass_s3')).toBeNull();
      expect(await purchase(sessionId)).toMatchObject({ status: 'refunded', grant_result: expect.objectContaining({ nothingLeft: true, items: [] }) });
      expect(stripe.refunds.get(session.payment_intent as string)?.[0]).toMatchObject({ status: 'succeeded', amount: 799 });
      expect(await coins(me.id)).toBe(0);
    });

    it('Codex: a Road row that is also sold is not the pass\'s; the generic catalogue excludes the pass even with legacy pricing', async () => {
      const both = `zm_test_road_both_${randomUUID().slice(0, 8)}`;
      await db.sql`INSERT INTO store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
        VALUES (${both}, 'cosmetic', '{"en":"Both"}', '{}', 3000, 'coins',
          ${db.sql.json({ game: 'zone_match', slot: 'ball', itemId: 'season3-road', rarity: 'rare', acquire: 'both', season: 3, earn: { source: 'road', level: 12, season: 3, store: true } })}, false, 9997)`;
      const before = config.SEASON_PASS_PRICE_CENTS;
      try {
        const me = await user();
        const found = await offer(me.id, PASS);
        expect(found.quote.items.map((i) => i.slug)).not.toContain(both);
        expect(found.contents!.map((c) => c.slug)).not.toContain(both);
        config.SEASON_PASS_PRICE_CENTS = 999;
        expect((await storeService.listProducts()).items.some((p) => p.slug === PASS)).toBe(false);
      } finally {
        config.SEASON_PASS_PRICE_CENTS = before;
        await db.sql`DELETE FROM store_products WHERE slug = ${both}`;
      }
    });

    it('Codex: the level hook reads the live catalogue (a Road item published a moment ago still gets its receipt)', async () => {
      const { earnProducts } = await import('../../src/modules/items/items.grants.js');
      await earnProducts();
      const fresh = `zm_test_road_new_${randomUUID().slice(0, 8)}`;
      await db.sql`INSERT INTO store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
        VALUES (${fresh}, 'cosmetic', '{"en":"Fresh"}', '{}', 3000, 'coins',
          ${db.sql.json({ game: 'zone_match', slot: 'ball', itemId: 'season3-road', rarity: 'rare', acquire: 'earn', season: 3, earn: { source: 'road', level: 5, season: 3, store: true } })}, false, 9996)`;
      try {
        const me = await user();
        expect(await earnByLevel(me.id, 5)).toContain(fresh);
      } finally {
        await db.sql`DELETE FROM item_grant_receipts WHERE product_id IN (SELECT id FROM store_products WHERE slug = ${fresh})`;
        await db.sql`DELETE FROM user_inventory WHERE product_id IN (SELECT id FROM store_products WHERE slug = ${fresh})`;
        await db.sql`DELETE FROM store_products WHERE slug = ${fresh}`;
      }
    });

    it('nothing left to unlock: not sold (no purchase row, no claim)', async () => {
      const me = await user();
      await earnByLevel(me.id, 50);
      const found = await offer(me.id, PASS);
      expect(found.quote.items).toEqual([]);
      await expect(realMoneyService.createCheckout(me, PASS, found.quoteHash, { ...US })).rejects.toMatchObject({ code: 'already_owned' });
      expect(await claimRow(me.id, 'season_pass_s3')).toBeNull();
      expect((await db.sql`SELECT 1 FROM store_purchases WHERE user_id = ${me.id}`).length).toBe(0);
    });

    it('a full refund takes back what the pass gave except items also earned by level; the claim stays used', async () => {
      const me = await user();
      const { sessionId } = await passCheckout(me);
      const session = stripe.paid(sessionId);
      await fulfil(session);
      // Reached L10 after buying: that item is earned too (receipt written though it was already held).
      expect(await earnByLevel(me.id, 10)).toEqual([]);
      const pi = session.payment_intent as string;
      stripe.refund(pi);
      expect(await realMoneyService.reconcileReversals(event('charge.refunded'), pi)).toBe('applied');
      expect(await qty(me.id, extra)).toBe(1);
      expect(await qty(me.id, ROAD_BALL)).toBe(0);
      expect(await purchase(sessionId)).toMatchObject({ status: 'refunded', clawback: expect.objectContaining({ full: true, owedMinor: 0, debtMinor: 0 }) });
      expect(((await purchase(sessionId)).clawback as { itemsRetained: string[] }).itemsRetained.sort()).toEqual(await roadUpTo(10));
      expect(await offer(me.id, PASS)).toMatchObject({ claimed: true, claimRefunded: true });
      await expect(passCheckout(me)).rejects.toMatchObject({ code: 'already_claimed' });
    });

    it('a partial refund keeps the pass; a dispute takes it and a won dispute gives it back', async () => {
      const me = await user();
      const { sessionId } = await passCheckout(me);
      const session = stripe.paid(sessionId);
      await fulfil(session);
      const pi = session.payment_intent as string;
      stripe.refund(pi, 100);
      await realMoneyService.reconcileReversals(event('charge.refunded'), pi);
      expect(await qty(me.id, ROAD_BALL)).toBe(1);
      expect(await purchase(sessionId)).toMatchObject({ status: 'completed' });
      const dispute = stripe.dispute(pi, 'needs_response', 699);
      await realMoneyService.reconcileReversals(event('charge.dispute.created'), pi);
      expect(await qty(me.id, ROAD_BALL)).toBe(0);
      expect(await qty(me.id, extra)).toBe(0);
      dispute.status = 'won';
      await realMoneyService.reconcileReversals(event('charge.dispute.closed'), pi);
      expect(await qty(me.id, ROAD_BALL)).toBe(1);
      expect(await qty(me.id, extra)).toBe(1);
      expect(await coins(me.id)).toBe(0);
    });

    it('reduced tier: authorized, captured for a reduced-tier card and granted; a standard-tier card is voided', async () => {
      const me = await user();
      const { sessionId, quote } = await passCheckout(me, GE);
      expect(quote).toMatchObject({ tier: 'reduced', priceCents: 449 });
      expect(await settle(stripe.authorized(sessionId, 'GE'))).not.toBeNull();
      expect(await qty(me.id, ROAD_BALL)).toBe(1);

      const other = await user();
      const second = await passCheckout(other, GE);
      expect(await settle(stripe.authorized(second.sessionId, 'US'))).toBeNull();
      expect(await qty(other.id, ROAD_BALL)).toBe(0);
      expect(await claimRow(other.id, 'season_pass_s3')).toBeNull();
    });

    describe('with the Season Road (W1)', () => {
      const SEASON = { id: 900_000 + Math.floor(Math.random() * 90_000), number: 3 };
      const ROAD_TO_10 = ['card_anim_road', 'zm_ball_road', 'zm_cel_road', 'zm_tifo_road'];
      /** The Road's own level-up and grants, under the member's lock (what a finish does). */
      const roadTo = async (userId: string, level: number) => {
        const road = await import('../../src/modules/season-road/season-road.service.js');
        const { xpForLevel } = await import('../../src/modules/season-road/road.definitions.js');
        await db.sql.begin(async (tx) => {
          await tx`SELECT 1 FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
          const [p] = await tx<Array<{ xp: number }>>`SELECT xp FROM season_road_progress WHERE user_id = ${userId} AND season_id = ${SEASON.id}`;
          await road.addXpInTx(tx as never, userId, SEASON, xpForLevel(level) - (p?.xp ?? 0));
          await road.grantOwedInTx(tx as never, userId);
        });
      };
      const resultOf = async (sessionId: string) => (await purchase(sessionId)).grant_result as { items: Array<{ slug: string }> };

      it('levels before the pass: the pass quotes and grants only the rest; one copy of each', async () => {
        const me = await user();
        await roadTo(me.id, 10);
        for (const slug of ROAD_TO_10) expect(await qty(me.id, slug)).toBe(1);
        const { sessionId, quote } = await passCheckout(me);
        expect(quote.items.map((i) => i.slug)).not.toEqual(expect.arrayContaining([ROAD_TO_10[0]]));
        await fulfil(stripe.paid(sessionId));
        for (const slug of await roadSlugs()) expect(await qty(me.id, slug)).toBe(1);
        const granted = (await resultOf(sessionId)).items.map((i) => i.slug);
        for (const slug of ROAD_TO_10) expect(granted).not.toContain(slug);
        expect(await coins(me.id)).toBe(200);
      });

      it('pass before levels: earn receipts are still written; a full refund keeps those and takes the rest', async () => {
        const me = await user();
        const { sessionId } = await passCheckout(me);
        const session = stripe.paid(sessionId);
        await fulfil(session);
        await roadTo(me.id, 10);
        const receipts = await db.sql<Array<{ slug: string }>>`
          SELECT p.slug FROM item_grant_receipts r JOIN store_products p ON p.id = r.product_id
          WHERE r.user_id = ${me.id} AND r.source_ref = 'road:s3' ORDER BY p.slug`;
        expect(receipts.map((r) => r.slug)).toEqual(ROAD_TO_10);
        for (const slug of ROAD_TO_10) expect(await qty(me.id, slug)).toBe(1);
        const pi = session.payment_intent as string;
        stripe.refund(pi);
        expect(await realMoneyService.reconcileReversals(event('charge.refunded'), pi)).toBe('applied');
        for (const slug of ROAD_TO_10) expect(await qty(me.id, slug)).toBe(1);
        expect(await qty(me.id, ROAD_BALL)).toBe(0);
        expect(await qty(me.id, 'zm_cel_road_finisher')).toBe(0);
        expect(((await purchase(sessionId)).clawback as { itemsRetained: string[] }).itemsRetained.sort()).toEqual(ROAD_TO_10);
        await roadTo(me.id, 50);
        expect(await qty(me.id, ROAD_BALL)).toBe(1);
      });

      it('catch-up: a pass that granted fewer Road items gets the missing ones under the same purchase, once', async () => {
        const me = await user();
        const { sessionId } = await passCheckout(me);
        const session = stripe.paid(sessionId);
        await fulfil(session);
        // As if paid before these two were in the catalogue: not quoted, not granted, not held.
        const later = ['profile_frame_road_finisher', 'zm_tifo_road_live'];
        const ids = (await db.sql<Array<{ id: string }>>`SELECT id FROM store_products WHERE slug IN ${db.sql(later)}`).map((r) => r.id);
        await db.sql`DELETE FROM user_inventory WHERE user_id = ${me.id} AND product_id IN ${db.sql(ids)}`;
        await db.sql`
          UPDATE store_purchases SET
            grant_quote = jsonb_set(grant_quote, '{items}', (SELECT COALESCE(jsonb_agg(i), '[]'::jsonb) FROM jsonb_array_elements(grant_quote->'items') i WHERE NOT (i->>'slug' = ANY(${later}::text[])))),
            grant_result = jsonb_set(grant_result, '{items}', (SELECT COALESCE(jsonb_agg(i), '[]'::jsonb) FROM jsonb_array_elements(grant_result->'items') i WHERE NOT (i->>'slug' = ANY(${later}::text[]))))
          WHERE stripe_checkout_id = ${sessionId}`;
        const before = (await resultOf(sessionId)).items.length;

        expect(await realMoneyService.catchUpSeasonPass(me.id, 3)).toBe(2);
        expect(await realMoneyService.catchUpSeasonPass(me.id, 3)).toBe(0);
        for (const slug of later) expect(await qty(me.id, slug)).toBe(1);
        const items = (await resultOf(sessionId)).items.map((i) => i.slug);
        expect(items).toHaveLength(before + 2);
        expect(items.slice(-2).sort()).toEqual(later);
        const [log] = await db.sql<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM store_transaction_logs l JOIN store_purchases p ON p.id = l.purchase_id
          WHERE p.stripe_checkout_id = ${sessionId} AND l.reason = 'season_pass_catch_up'`;
        expect(log!.n).toBe(1);

        const pi = session.payment_intent as string;
        stripe.refund(pi);
        await realMoneyService.reconcileReversals(event('charge.refunded'), pi);
        for (const slug of later) expect(await qty(me.id, slug)).toBe(0);
        expect(await realMoneyService.catchUpSeasonPass(me.id, 3)).toBe(0);
        for (const slug of later) expect(await qty(me.id, slug)).toBe(0);
      });

      it('an old checkout paid after a Road item was added: the webhook grants it too, under that purchase', async () => {
        const me = await user();
        const slug = 'zm_cel_road_finisher';
        await db.sql`UPDATE store_products SET metadata = jsonb_set(metadata, '{earn,season}', '99') WHERE slug = ${slug}`;
        let checkoutDone: Awaited<ReturnType<typeof passCheckout>>;
        try {
          checkoutDone = await passCheckout(me);
        } finally {
          await db.sql`UPDATE store_products SET metadata = jsonb_set(metadata, '{earn,season}', '3') WHERE slug = ${slug}`;
        }
        expect(checkoutDone.quote.items.map((i) => i.slug)).not.toContain(slug);
        await fulfil(stripe.paid(checkoutDone.sessionId));
        expect(await qty(me.id, slug)).toBe(1);
        expect((await resultOf(checkoutDone.sessionId)).items.map((i) => i.slug)).toContain(slug);
        expect(await realMoneyService.catchUpSeasonPass(me.id, 3)).toBe(0);
      });

      it('full refund while the Road skin receipt is still owed (items were off at the level-up): the skin stays', async () => {
        const me = await user();
        const { sessionId } = await passCheckout(me);
        const session = stripe.paid(sessionId);
        await fulfil(session);
        config.SEASON3_ITEMS_ENABLED = false;
        await roadTo(me.id, 10);
        const owed = await db.sql<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM road_reward_receipts WHERE user_id = ${me.id} AND kind = 'skin' AND granted_at IS NULL`;
        expect(owed[0]!.n).toBe(ROAD_TO_10.length);
        const earnReceipts = await db.sql`SELECT 1 FROM item_grant_receipts WHERE user_id = ${me.id} AND source_ref = 'road:s3'`;
        expect(earnReceipts).toHaveLength(0);
        const pi = session.payment_intent as string;
        stripe.refund(pi);
        expect(await realMoneyService.reconcileReversals(event('charge.refunded'), pi)).toBe('applied');
        for (const slug of ROAD_TO_10) expect(await qty(me.id, slug)).toBe(1);
        expect(await qty(me.id, ROAD_BALL)).toBe(0);
        expect(((await purchase(sessionId)).clawback as { itemsRetained: string[] }).itemsRetained.sort()).toEqual(ROAD_TO_10);
        config.SEASON3_ITEMS_ENABLED = true;
        await roadTo(me.id, 10);
        for (const slug of ROAD_TO_10) expect(await qty(me.id, slug)).toBe(1);
      });

      describe('rollout switches (the Road launch items join the pass only while the Road is live)', () => {
        const launch = async () => (await roadSlugs()).filter((slug) => ROAD_LAUNCH.has(slug));
        const legacy = async () => (await roadSlugs()).filter((slug) => !ROAD_LAUNCH.has(slug));
        let ROAD_LAUNCH: ReadonlySet<string> = new Set();
        beforeAll(async () => {
          ROAD_LAUNCH = (await import('../../src/modules/season-road/road.definitions.js')).ROAD_LAUNCH_SLUGS;
        });

        it('Items and cash on, Road off: the offer and the grant are the pre-Road pass (no launch items)', async () => {
          roadLive(false);
          const me = await user();
          const found = await offer(me.id, PASS);
          expect(found.quote.items.map((i) => i.slug).sort()).toEqual(await legacy());
          expect(found.contents!.map((c) => c.slug)).not.toEqual(expect.arrayContaining([...(await launch())].slice(0, 1)));
          const { sessionId } = await passCheckout(me);
          await fulfil(stripe.paid(sessionId));
          for (const slug of await legacy()) expect(await qty(me.id, slug)).toBe(1);
          for (const slug of await launch()) expect(await qty(me.id, slug)).toBe(0);
          expect(await realMoneyService.catchUpSeasonPass(me.id, 3)).toBe(0);
        });

        it('a pre-Road checkout settling with Road, Rewards and Items all off: exactly its signed quote; the launch items come once the Road is live', async () => {
          roadLive(false);
          const me = await user();
          const { sessionId, quote } = await passCheckout(me);
          expect(quote.items.map((i) => i.slug).sort()).toEqual(await legacy());
          config.SEASON3_ITEMS_ENABLED = false;
          await fulfil(stripe.paid(sessionId));
          expect((await purchase(sessionId)).status).toBe('completed');
          for (const slug of await legacy()) expect(await qty(me.id, slug)).toBe(1);
          for (const slug of await launch()) expect(await qty(me.id, slug)).toBe(0);
          expect(await realMoneyService.catchUpSeasonPass(me.id, 3)).toBe(0);

          config.SEASON3_ITEMS_ENABLED = true;
          flags.SEASON3_ROAD_ENABLED = true; // Rewards still off: not live
          expect(await realMoneyService.catchUpSeasonPass(me.id, 3)).toBe(0);
          roadLive(true);
          // The Road read's catch-up: every season's passes (a season rollover since the checkout changes nothing).
          expect(await realMoneyService.catchUpSeasonPass(me.id)).toBe((await launch()).length);
          expect(await realMoneyService.catchUpSeasonPass(me.id)).toBe(0);
          for (const slug of await launch()) expect(await qty(me.id, slug)).toBe(1);
          expect((await resultOf(sessionId)).items.map((i) => i.slug).sort()).toEqual((await roadSlugs()).sort());
        });

        it('a pre-Road checkout paid after the Road went live: the webhook adds the launch items under that purchase', async () => {
          roadLive(false);
          const me = await user();
          const { sessionId } = await passCheckout(me);
          roadLive(true);
          await fulfil(stripe.paid(sessionId));
          for (const slug of await roadSlugs()) expect(await qty(me.id, slug)).toBe(1);
          expect((await resultOf(sessionId)).items.map((i) => i.slug).sort()).toEqual((await roadSlugs()).sort());
        });

        it('a Road-live checkout settling after the switches went off: still exactly its signed quote; refunds still apply', async () => {
          const me = await user();
          const { sessionId, quote } = await passCheckout(me);
          expect(quote.items).toHaveLength((await roadSlugs()).length);
          roadLive(false);
          config.SEASON3_ITEMS_ENABLED = false;
          const session = stripe.paid(sessionId);
          await fulfil(session);
          for (const slug of await roadSlugs()) expect(await qty(me.id, slug)).toBe(1);
          const pi = session.payment_intent as string;
          stripe.refund(pi);
          expect(await realMoneyService.reconcileReversals(event('charge.refunded'), pi)).toBe('applied');
          for (const slug of await roadSlugs()) expect(await qty(me.id, slug)).toBe(0);
        });
      });

      it('no catch-up for a pass that was a duplicate charge or had nothing left', async () => {
        const me = await user();
        const { sessionId } = await passCheckout(me);
        await earnByLevel(me.id, 50);
        await fulfil(stripe.paid(sessionId));
        expect(await purchase(sessionId)).toMatchObject({ grant_result: expect.objectContaining({ nothingLeft: true }) });
        await db.sql`DELETE FROM user_inventory WHERE user_id = ${me.id}`;
        expect(await realMoneyService.catchUpSeasonPass(me.id, 3)).toBe(0);
        expect(await qty(me.id, ROAD_BALL)).toBe(0);
      });
    });

    it('Road items stay unsold one by one: no coin purchase, not inside another bundle; Season 3 off hides the pass', async () => {
      const me = await user(50_000);
      await expect(storeService.purchaseWithCoins(me.id, ROAD_BALL, { requestId: randomUUID() })).rejects.toBeTruthy();
      expect(await qty(me.id, ROAD_BALL)).toBe(0);
      const slug = `s3_test_${randomUUID().slice(0, 8)}`;
      await db.sql`INSERT INTO store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
        VALUES (${slug}, 'chest', '{"en":"Bad"}', '{}', 499, 'usd', ${db.sql.json({ season: 3, chestId: 'bad_road', coins: 1, reducedPriceCents: 299, contents: [{ slug: ROAD_BALL, quantity: 1 }] })}, true, 9999)`;
      try {
        expect((await realMoneyService.listOffers(me.id, US)).offers.map((o) => o.slug)).not.toContain(slug);
      } finally {
        await db.sql`DELETE FROM store_products WHERE slug = ${slug}`;
      }
      config.SEASON3_ITEMS_ENABLED = false;
      await expect(realMoneyService.listOffers(me.id, US)).rejects.toMatchObject({ statusCode: 404 });
      await expect(realMoneyService.createCheckout(me, PASS, 'f'.repeat(64), { ...US })).rejects.toMatchObject({ statusCode: 404 });
      expect((await storeService.listProducts()).items.map((p) => p.slug)).not.toContain(PASS);
    });
  });
});
