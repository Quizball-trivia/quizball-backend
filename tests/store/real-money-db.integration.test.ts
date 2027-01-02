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
const { fakeStripe } = await import('./helpers/fake-stripe.js');

const US = { country: 'US' };
const GE = { country: 'GE' };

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

/** The coins in each bundle and pack (the catalogue's: 20261221210000). A pack's slug is its id and keeps its first amount. */
const KIT_COINS = 10_000;
const SET_COINS = 15_000;
const PACK_S = 10_000; // s3_coins_8500, $4.99
const PACK_M = 22_000; // s3_coins_18000, $9.99
const PACK_L = 50_000; // s3_coins_38000, $19.99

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
    config.STORE_CARD_COUNTRY_CHECK_ENABLED = true;
    config.STRIPE_SUCCESS_URL = 'http://localhost:3000/store?purchase=success';
    config.STRIPE_CANCEL_URL = 'http://localhost:3000/store?purchase=cancelled';
    // The Fan Kit's launch price ends by the calendar: these run at its lasting one, and one test below at the other.
    await db.sql`UPDATE store_products SET metadata = metadata - 'launch' WHERE slug = 's3_fan_kit'`;
    cashBundlesActive = await db.sql<Array<{ slug: string; is_active: boolean }>>`SELECT slug, is_active FROM store_products WHERE slug = ANY(${CASH_BUNDLES}::text[])`;
    await db.sql`UPDATE store_products SET is_active = true WHERE slug = ANY(${CASH_BUNDLES}::text[])`;
  });
  beforeEach(() => {
    oldCatalogue.enabled = true;
    config.SEASON3_ITEMS_ENABLED = true;
    config.REAL_MONEY_ENABLED = true;
    config.STORE_CARD_COUNTRY_CHECK_ENABLED = true;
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
    it('limits native offers and products to mapped cash items, even with Stripe enabled', async () => {
      const me = await user();
      const mapped = new Set(['s3_coins_8500']);
      for (const catalog of [mapped, new Set<string>()]) {
        const offers = await realMoneyService.listOffers(me.id, US, catalog);
        expect(offers.offers.map((o) => o.slug)).toEqual([...catalog]);
        const listed = await storeService.listProducts(catalog);
        expect(listed.items.filter((item) => item.slug.startsWith('s3_')).map((item) => item.slug)).toEqual([...catalog]);
      }
    });

    it('lists exactly Lineup A, no helplines and no bonus anywhere, in the tier of the request country', async () => {
      const me = await user();
      const us = await realMoneyService.listOffers(me.id, US);
      expect(us.tier).toBe('standard');
      const price = (list: typeof us) => Object.fromEntries(list.offers.map((o) => [o.slug, o.quote.priceCents]));
      expect(price(us)).toEqual({ s3_toxic_cards: 599, s3_fan_kit: 499, s3_starter_kit: 299, s3_coins_8500: 499, s3_coins_18000: 999, s3_coins_38000: 1999, s3_season_set: 999, s3_season_pass: 799 });
      const ge = await realMoneyService.listOffers(me.id, GE);
      expect(ge.tier).toBe('reduced');
      expect(price(ge)).toEqual({ s3_toxic_cards: 349, s3_fan_kit: 299, s3_starter_kit: 149, s3_coins_8500: 299, s3_coins_18000: 599, s3_coins_38000: 1199, s3_season_set: 599, s3_season_pass: 449 });
      expect(ge.offers.every((o) => o.quote.tier === 'reduced' && o.standardPriceCents > o.quote.priceCents)).toBe(true);
      expect(price(await realMoneyService.listOffers(me.id, { country: 'GE', standard: true }))).toEqual(price(us));
      expect((await realMoneyService.listOffers(me.id, { country: null })).tier).toBe('standard');
      // A bundle line is a game cosmetic or an avatar jersey; each bundle holds exactly one jersey.
      for (const o of us.offers) expect(o.quote.items.every((item) => item.type === 'cosmetic' || item.type === 'avatar')).toBe(true);
      for (const slug of ['s3_starter_kit', 's3_season_set']) {
        expect(us.offers.find((o) => o.slug === slug)!.quote.items.filter((item) => item.type === 'avatar')).toHaveLength(1);
      }
      expect(JSON.stringify(us)).not.toMatch(/bonus|helpline/i);
    });

    it('bundles: limits, store value and its "≈ $" at the $9.99 pack rate of the tier', async () => {
      const me = await user();
      const kit = await offer(me.id, 's3_starter_kit');
      // 10,000 coins + a Rare ball (3,000) + frame (600) + card animation (1,500) + celebration (1,500) + jersey (10,000).
      expect(kit).toMatchObject({ limit: 'account', claimed: false, storeValue: 26600, storeValueCents: Math.round((26600 * 999) / PACK_M) });
      expect(kit.choices!.map((c) => c.slug)).toEqual(['zm_ball_aztec86', 'zm_ball_tricolour98', 'zm_ball_waves22']);
      expect(kit.quote).toMatchObject({ coins: KIT_COINS, choice: 'zm_ball_aztec86', totalCoins: KIT_COINS });
      expect(kit.quote.items.map((item) => item.slug).sort()).toEqual(['avatar_jersey_street_football', 'card_anim_keepy_ups', 'profile_frame_kickabout', 'zm_ball_aztec86', 'zm_cel_aeroplane']);
      const set = await offer(me.id, 's3_season_set', GE);
      // 15,000 coins + Season 3 Ball (8,000) + celebration (5,000) + card animation (5,000) + jersey (10,000).
      expect(set).toMatchObject({ limit: 'season', storeValue: 43000, storeValueCents: Math.round((43000 * 599) / PACK_M), choices: null });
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
      expect(quote).toMatchObject({ kind: 'coin_pack', tier: 'standard', priceCents: 499, currency: 'usd', coins: PACK_S, totalCoins: PACK_S });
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
      expect(quote).toMatchObject({ tier: 'reduced', priceCents: 599, coins: PACK_M });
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
      // Ticket packs were removed: never listed or sold, whatever the switches say (404 once switched off, else 409).
      await expect(storeService.createCheckoutSession(me.id, 'ticket_pack_1', { user: me }))
        .rejects.toSatisfy((error: { statusCode?: number }) => error.statusCode === 404 || error.statusCode === 409);
      expect(listed.filter((p) => p.type === 'ticket_pack')).toEqual([]);
      expect(stripe.client.checkout.sessions.create).toHaveBeenCalledTimes(1);
      await fulfil(stripe.paid(pending.sessionId));
      expect(await coins(me.id)).toBe(PACK_S);
    });

    it('Season 3 and cash both off (prod today): the catalogue is exactly the legacy one, without ticket packs', async () => {
      config.SEASON3_ITEMS_ENABLED = false;
      config.REAL_MONEY_ENABLED = false;
      const listed = (await storeService.listProducts()).items;
      const legacy = await db.sql<Array<{ slug: string }>>`
        SELECT slug FROM store_products WHERE is_active AND type IN ('coin_pack', 'avatar', 'chance_card')
          AND NOT (type = 'coin_pack' AND metadata->>'season' IS NOT DISTINCT FROM '3') ORDER BY sort_order, created_at`;
      expect(listed.map((p) => p.slug).sort()).toEqual(legacy.map((r) => r.slug).sort());
      expect(listed.filter((p) => p.type === 'ticket_pack')).toEqual([]);
      expect(listed.some((p) => p.slug.startsWith('coin_pack_'))).toBe(true);
      // The cash switch covers the legacy Stripe path too.
      await expect(storeService.createCheckoutSession((await user()).id, 'coin_pack_100')).rejects.toMatchObject({ statusCode: 403, code: 'feature_disabled' });
    });

    it('a ticket pack is never sold for coins: still switched on it is unavailable, switched off it is not found', async () => {
      const me = await user(10_000);
      const [pack] = await db.sql<Array<{ slug: string; is_active: boolean }>>`
        SELECT slug, is_active FROM store_products WHERE type = 'ticket_pack' AND currency = 'coins' ORDER BY slug LIMIT 1`;
      try {
        await db.sql`UPDATE store_products SET is_active = true WHERE slug = ${pack.slug}`;
        await expect(storeService.purchaseWithCoins(me.id, pack.slug)).rejects.toMatchObject({ statusCode: 409, code: 'item_unavailable' });
        await db.sql`UPDATE store_products SET is_active = false WHERE slug = ${pack.slug}`;
        await expect(storeService.purchaseWithCoins(me.id, pack.slug)).rejects.toMatchObject({ statusCode: 404 });
        expect(await coins(me.id)).toBe(10_000);
      } finally {
        await db.sql`UPDATE store_products SET is_active = ${pack.is_active} WHERE slug = ${pack.slug}`;
      }
    });

    it('a paid ticket pack checkout completes with nothing granted and an error naming the purchase', async () => {
      const { logger } = await import('../../src/core/logger.js');
      const errorSpy = vi.spyOn(logger, 'error');
      const me = await user(30);
      const sessionId = `cs_test_tix_${randomUUID()}`;
      const [before] = await db.sql<Array<{ tickets: number }>>`SELECT tickets FROM users WHERE id = ${me.id}`;
      const [row] = await db.sql<Array<{ id: string }>>`
        INSERT INTO store_purchases (user_id, product_id, stripe_checkout_id, amount_cents, currency)
        SELECT ${me.id}, id, ${sessionId}, 999, 'usd' FROM store_products WHERE type = 'ticket_pack' ORDER BY slug LIMIT 1
        RETURNING id`;
      try {
        await storeService.fulfillCheckout(sessionId, `pi_${randomUUID()}`);
        expect((await purchase(sessionId)).status).toBe('completed');
        expect(await coins(me.id)).toBe(30);
        const [after] = await db.sql<Array<{ tickets: number }>>`SELECT tickets FROM users WHERE id = ${me.id}`;
        expect(after.tickets).toBe(before.tickets);
        const [log] = await db.sql<Array<{ coins_delta: number; tickets_delta: number; refund_required: string | null }>>`
          SELECT coins_delta, tickets_delta, (CASE WHEN jsonb_typeof(metadata) = 'string' THEN (metadata #>> '{}')::jsonb ELSE metadata END)->>'refundRequired' AS refund_required
          FROM store_transaction_logs WHERE purchase_id = ${row.id} AND event_type = 'fulfillment_succeeded'`;
        expect(log).toMatchObject({ coins_delta: 0, tickets_delta: 0, refund_required: 'true' });
        expect(errorSpy).toHaveBeenCalledWith(expect.objectContaining({ purchaseId: row.id }), expect.stringContaining('nothing granted'));
      } finally {
        errorSpy.mockRestore();
        await db.sql`DELETE FROM store_purchases WHERE id = ${row.id}`;
      }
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
      expect(await coins(me.id)).toBe(100 + PACK_L);
      expect((await purchase(sessionId)).grant_result).toMatchObject({ coins: PACK_L, totalCoins: PACK_L });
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
      expect(await coins(me.id)).toBe(PACK_S);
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
      expect(await coins(me.id)).toBe(PACK_S);
    });

    it('paid in another currency (Adaptive Pricing): checked against the converted source amount', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500');
      const gel = { amount_total: 1344, currency: 'gel' };
      await expect(fulfil(stripe.paid(sessionId, { ...gel, currency_conversion: { amount_total: 498, amount_subtotal: 498, fx_rate: '2.69', source_currency: 'usd' } as never }))).rejects.toBeDefined();
      await fulfil(stripe.paid(sessionId, { ...gel, currency_conversion: { amount_total: 499, amount_subtotal: 499, fx_rate: '2.69', source_currency: 'usd' } as never }));
      expect(await coins(me.id)).toBe(PACK_S);
    });
  });

  describe('reduced tier: enforced by the card country', () => {
    it('with the card check off, any card pays the reduced price and gets the purchase', async () => {
      config.STORE_CARD_COUNTRY_CHECK_ENABLED = false;
      const me = await user();
      for (const [index, country] of ['US', null].entries()) {
        const { sessionId } = await checkout(me, 's3_coins_18000', GE);
        const session = stripe.authorized(sessionId, country);
        expect(await settle(session)).toMatchObject({ cardCountry: country, status: 'succeeded', amountReceived: 599 });
        await settle(session);
        expect(await purchase(sessionId)).toMatchObject({ status: 'completed', tier_check: { outcome: 'captured', cardCountry: country } });
        expect(await coins(me.id)).toBe(PACK_M * (index + 1));
      }
      expect(stripe.client.paymentIntents.cancel).not.toHaveBeenCalled();
      const { sessionId } = await checkout(me, 's3_coins_8500', GE);
      expect(await settle(stripe.authorized(sessionId, 'US', { amount_total: 1 }))).toBeNull();
      expect(await purchase(sessionId)).toMatchObject({ status: 'failed', tier_check: { outcome: 'voided', reason: 'quote_mismatch' } });
    });

    it('a purchase refunded while the card check was on is never delivered by a later event once it is off', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_18000', GE);
      const session = stripe.authorized(sessionId, 'US');
      const intent = stripe.intents.get(session.payment_intent as string)!;
      intent.status = 'succeeded';
      intent.received = intent.amount;
      expect(await settle(session)).toBeNull();
      config.STORE_CARD_COUNTRY_CHECK_ENABLED = false;
      expect(await settle(session)).toBeNull();
      // Also when the refund was recorded while this event was already past its first read.
      await expect(storeService.fulfillCheckout(session.id, session.payment_intent as string, { id: `evt_${randomUUID()}`, type: 'checkout.session.completed', session, captured: { paymentIntentId: session.payment_intent as string, cardCountry: 'US', status: 'succeeded', amountReceived: 599, currency: 'usd' } })).rejects.toBeDefined();
      expect(await coins(me.id)).toBe(0);
      expect(stripe.client.refunds.create).toHaveBeenCalledTimes(1);
      expect(await purchase(sessionId)).toMatchObject({ status: 'failed', grant_result: null, tier_check: { outcome: 'refunded' } });
    });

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
      expect(await coins(me.id)).toBe(PACK_M);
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
      expect(quote).toMatchObject({ choice: 'zm_ball_waves22', priceCents: 299, coins: KIT_COINS });
      await fulfil(stripe.paid(url.split('/').pop()!));
      expect(await coins(me.id)).toBe(KIT_COINS);
      expect(await qty(me.id, 'zm_ball_waves22')).toBe(1);
      expect(await qty(me.id, 'profile_frame_kickabout')).toBe(1);
      expect(await qty(me.id, 'zm_ball_aztec86')).toBe(0);
      // One card animation, one celebration and one jersey come with it.
      for (const slug of ['card_anim_keepy_ups', 'zm_cel_aeroplane', 'avatar_jersey_street_football']) expect(await qty(me.id, slug)).toBe(1);
    });

    it('a jersey already owned becomes coins at 75% of its price, like any other line; one bought after the quote too', async () => {
      const me = await user();
      await grant(me.id, 'avatar_jersey_street_football');
      const kit = await offer(me.id, 's3_starter_kit');
      expect(kit.quote.converted).toEqual([expect.objectContaining({ slug: 'avatar_jersey_street_football', coins: 7500 })]);
      expect(kit.quote.items.some((item) => item.type === 'avatar')).toBe(false);
      const { sessionId } = await checkout(me, 's3_starter_kit');
      await fulfil(stripe.paid(sessionId));
      expect(await coins(me.id)).toBe(KIT_COINS + 7500);
      expect(await qty(me.id, 'avatar_jersey_street_football')).toBe(1);

      const late = await user();
      const set = await checkout(late, 's3_season_set');
      expect(set.quote.items.find((item) => item.slug === 'avatar_jersey_gold_champion')).toMatchObject({ type: 'avatar', value: 7500 });
      await grant(late.id, 'avatar_jersey_gold_champion');
      await fulfil(stripe.paid(set.sessionId));
      expect(await qty(late.id, 'avatar_jersey_gold_champion')).toBe(1);
      expect(await coins(late.id)).toBe(SET_COINS + 7500);
      expect((await purchase(set.sessionId)).grant_result).toMatchObject({ converted: [expect.objectContaining({ slug: 'avatar_jersey_gold_champion', coins: 7500, late: true })] });
    });

    it('owned items become coins at 75% of their store price, in the quote and the Stripe description', async () => {
      const me = await user();
      await grant(me.id, 'zm_ball_aztec86');
      await grant(me.id, 'profile_frame_kickabout');
      const kit = await offer(me.id, 's3_starter_kit');
      expect(kit.choices!.find((c) => c.slug === 'zm_ball_aztec86')!.quote.converted.map((c) => [c.slug, c.coins]).sort()).toEqual([['profile_frame_kickabout', 450], ['zm_ball_aztec86', 2250]]);
      expect(kit.choices!.find((c) => c.slug === 'zm_ball_waves22')!.quote.converted.map((c) => c.slug)).toEqual(['profile_frame_kickabout']);
      const { quote, sessionId } = await checkout(me, 's3_starter_kit');
      expect(quote.totalCoins).toBe(KIT_COINS + 2250 + 450);
      expect(stripe.sessions.get(sessionId)!.params.line_items![0].price_data!.product_data!.description).toContain('already owned, +2,250 coins instead');
      await fulfil(stripe.paid(sessionId));
      expect(await coins(me.id)).toBe(KIT_COINS + 2700);
      expect(await qty(me.id, 'zm_ball_aztec86')).toBe(1);
    });

    it('Season Set: a cosmetic bought after the quote is paid as its coins (late)', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_season_set');
      await grant(me.id, 'zm_cel_sky');
      await fulfil(stripe.paid(sessionId));
      expect(await qty(me.id, 'zm_ball_season3')).toBe(1);
      expect(await qty(me.id, 'zm_cel_sky')).toBe(1);
      expect(await coins(me.id)).toBe(SET_COINS + 3750);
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
      expect(await coins(me.id)).toBe(SET_COINS);
      expect(await qty(me.id, 'avatar_jersey_gold_champion')).toBe(1);
      // The buyer wears the bundle's jersey.
      await db.sql`UPDATE users SET avatar_customization = ${db.sql.json({ jersey: 'jersey_gold_champion', hair: 'hair_boy_basic' })} WHERE id = ${me.id}`;
      await setCoins(me.id, SET_COINS - 2000);
      stripe.refund(pi);
      const refund = event('charge.refunded');
      expect(await realMoneyService.reconcileReversals(refund, pi)).toBe('applied');
      expect(await realMoneyService.reconcileReversals(refund, pi)).toBe('duplicate');
      expect(await reconcile(pi, 'refund.updated')).toBe('unchanged');
      expect(await coins(me.id)).toBe(0);
      expect(await qty(me.id, 'zm_cel_sky')).toBe(0);
      expect(await qty(me.id, 'zm_ball_season3')).toBe(0);
      // The card animation and the jersey go back with the rest.
      expect(await qty(me.id, 'card_anim_finger_spin')).toBe(0);
      expect(await qty(me.id, 'avatar_jersey_gold_champion')).toBe(0);
      // No longer owned, so no longer worn: the slot falls back to the default look, the rest of the avatar stays.
      const [worn] = await db.sql<Array<{ avatar_customization: Record<string, string> | null }>>`SELECT avatar_customization FROM users WHERE id = ${me.id}`;
      expect(worn!.avatar_customization).toEqual({ hair: 'hair_boy_basic' });
      expect(await debt(me.id)).toBe(200000);
      expect(await purchase(sessionId)).toMatchObject({ status: 'refunded', clawback: expect.objectContaining({ full: true, owedMinor: SET_COINS * 100, debtMinor: 200000, coinsTaken: SET_COINS - 2000 }) });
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
      expect(await coins(me.id)).toBe(KIT_COINS);
      stripe.refund(pi, 100);
      expect(await reconcile(pi)).toBe('applied');
      // 100 of 299 cents: floor(500,000 × 100 / 299) minor units back.
      const share = Math.floor((KIT_COINS * 100 * 100) / 299);
      expect(await wallet(me.id)).toMatchObject({ coins: Math.floor((KIT_COINS * 100 - share) / 100), coin_fraction_minor: (KIT_COINS * 100 - share) % 100 });
      expect(await qty(me.id, BALL)).toBe(1);
      expect((await purchase(sessionId)).status).toBe('completed');
      expect(await qty(me.id, 'avatar_jersey_street_football')).toBe(1);
      // Wearing another jersey: taking the bundle's one back leaves the avatar alone.
      await db.sql`UPDATE users SET avatar_customization = ${db.sql.json({ jersey: 'jersey_green' })} WHERE id = ${me.id}`;
      stripe.refund(pi, 199);
      expect(await reconcile(pi)).toBe('applied');
      expect(await wallet(me.id)).toMatchObject({ coins: 0, coin_fraction_minor: 0, coin_debt_minor: '0' });
      expect(await qty(me.id, BALL)).toBe(0);
      expect(await qty(me.id, 'profile_frame_kickabout')).toBe(0);
      expect(await qty(me.id, 'avatar_jersey_street_football')).toBe(0);
      expect((await db.sql<Array<{ avatar_customization: unknown }>>`SELECT avatar_customization FROM users WHERE id = ${me.id}`)[0]!.avatar_customization).toEqual({ jersey: 'jersey_green' });
      expect((await purchase(sessionId)).status).toBe('refunded');
    });

    it('out of order: a failed refund seen first, then the older charge.refunded snapshot, changes nothing', async () => {
      const { me, pi } = await paidBundle(0);
      stripe.refund(pi, undefined, 'failed');
      expect(await reconcile(pi, 'refund.failed')).toBe('unchanged');
      expect(await reconcile(pi, 'charge.refunded')).toBe('unchanged');
      expect(await coins(me.id)).toBe(KIT_COINS);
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
      const owed = Math.floor(((PACK_S * 100) * 200) / 499);
      expect(await wallet(me.id)).toMatchObject({ coins: Math.floor(((PACK_S * 100) - owed) / 100), coin_fraction_minor: ((PACK_S * 100) - owed) % 100 });
      expect(await purchase(sessionId)).toMatchObject({ status: 'completed', clawback: expect.objectContaining({ refundIds: [expect.any(String)], refundedCents: 200, owedMinor: owed }) });
    });

    it('a refund that later fails is undone: its debt cancelled first, then coins and items (a cosmetic owned again → its coins)', async () => {
      const { me, pi } = await paidBundle(0);
      await setCoins(me.id, 1000);
      const refund = stripe.refund(pi);
      await reconcile(pi);
      expect(await coins(me.id)).toBe(0);
      expect(await debt(me.id)).toBe((KIT_COINS - 1000) * 100);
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
      expect(await coins(me.id)).toBe(KIT_COINS + 500);
      expect(await qty(me.id, BALL)).toBe(1);
      // The jersey taken by the dispute comes back with the rest.
      expect(await qty(me.id, 'avatar_jersey_street_football')).toBe(1);
      expect((await purchase(sessionId)).status).toBe('completed');
    });

    it('a dispute already won, or an inquiry, takes nothing', async () => {
      const { me, pi } = await paidBundle(0);
      stripe.dispute(pi, 'won');
      stripe.dispute(pi, 'warning_needs_response');
      expect(await reconcile(pi, 'charge.dispute.created')).toBe('unchanged');
      expect(await coins(me.id)).toBe(KIT_COINS);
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
      expect(await coins(me.id)).toBe(KIT_COINS);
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
      expect(await wallet(me.id)).toMatchObject({ coins: 0, coin_fraction_minor: 0, coin_debt_minor: String(KIT_COINS * 100 - 275) });
    });

    it('a reversal that arrives before its purchase is fulfilled is retried, not dropped', async () => {
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500');
      const session = stripe.paid(sessionId);
      const pi = session.payment_intent as string;
      stripe.refund(pi);
      const refund = event('charge.refunded');
      await expect(realMoneyService.reconcileReversals(refund, pi)).rejects.toMatchObject({ statusCode: 409 });
      // Applied right after the fulfilment (kept on the row): Stripe's retry then finds nothing left to change.
      await fulfil(session);
      expect(await coins(me.id)).toBe(0);
      expect(await realMoneyService.reconcileReversals(refund, pi)).toBe('unchanged');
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
      expect(await coins(me.id)).toBe(PACK_S);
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
      expect(await coins(me.id)).toBe(KIT_COINS);
      const late = stripe.paid(first.sessionId);
      await fulfil(late);
      expect(await coins(me.id)).toBe(KIT_COINS);
      expect(await qty(me.id, BALL)).toBe(1);
      const row = await purchase(first.sessionId);
      expect(row.grant_result).toMatchObject({ totalCoins: 0, items: [], duplicateOf: (await purchase(second.sessionId)).id });
      expect(stripe.client.refunds.create).toHaveBeenCalledWith(expect.objectContaining({ payment_intent: late.payment_intent, reason: 'duplicate' }), { idempotencyKey: `qb-refund-owed-${row.id}-0` });
      expect(row.clawback).toMatchObject({ duplicateRefundId: expect.any(String) });
      // Its refund event changes nothing else; the claim stays with the first payment that was granted.
      await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, late.payment_intent as string);
      expect((await purchase(first.sessionId)).status).toBe('refunded');
      expect(await coins(me.id)).toBe(KIT_COINS);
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
      expect(await coins(me.id)).toBe(KIT_COINS + 2250);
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
      expect(await coins(me.id)).toBe(KIT_COINS);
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
      expect(await coins(me.id)).toBe(KIT_COINS);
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
      expect(await coins(me.id)).toBe(PACK_S);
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
      expect(await coins(me.id)).toBe(Math.floor(((PACK_S * 100) - Math.floor(((PACK_S * 100) * 100) / 499)) / 100));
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
        expect.objectContaining({ slug: 'card_anim_finger_spin', line: 'fixed', type: 'cosmetic', slot: 'card_animation', rarity: 'epic' }),
        // A jersey is an avatar part: drawn from its part id (the web has its picture).
        expect.objectContaining({ slug: 'avatar_jersey_gold_champion', line: 'fixed', type: 'avatar', slot: 'jersey', itemId: 'jersey_gold_champion', rarity: 'legendary', name: expect.objectContaining({ en: 'Gold Champion' }) }),
      ]);
      expect((await storeService.listProducts()).items.some((p) => p.slug === 'zm_ball_season3')).toBe(false);
      const kit = await offer(me.id, 's3_starter_kit');
      expect(kit.contents!.map((line) => [line.slug, line.line])).toEqual([
        ['profile_frame_kickabout', 'fixed'], ['card_anim_keepy_ups', 'fixed'], ['zm_cel_aeroplane', 'fixed'], ['avatar_jersey_street_football', 'fixed'],
        ['zm_ball_aztec86', 'option'], ['zm_ball_tricolour98', 'option'], ['zm_ball_waves22', 'option'],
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
      expect(await coins(me.id)).toBe(KIT_COINS);
      expect(await claimRow(me.id)).toMatchObject({ status: 'granted' });
      expect((await run()).has(await idOf(sessionId))).toBe(false);
      await fulfil(stripe.paid(sessionId));
      expect(await coins(me.id)).toBe(KIT_COINS);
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
      expect(await coins(me.id)).toBe(PACK_S);
    });

    it('with the card check off, a reduced-tier hold is captured for any card', async () => {
      config.STORE_CARD_COUNTRY_CHECK_ENABLED = false;
      const me = await user();
      const { sessionId } = await checkout(me, 's3_coins_8500', GE);
      stripe.authorized(sessionId, 'DE');
      expect((await run()).get(await idOf(sessionId))).toBe('fulfilled');
      expect(await coins(me.id)).toBe(PACK_S);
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
  describe('Fan Kit (owner 12-25: made from the favourite club and the country, once per club)', () => {
    const KIT = 's3_fan_kit';
    const fan = async (club: string | null, country: string | null, startCoins = 0) => {
      const me = await user(startCoins);
      await db.sql`UPDATE users SET favorite_club = ${club}, country = ${country} WHERE id = ${me.id}`;
      return me;
    };
    const buy = async (me: Buyer, pick?: string, pricing: { country: string | null } = US) => {
      const { quoteHash } = pick ? (await offer(me.id, KIT, pricing)).choices!.find((c) => c.slug === pick)! : await offer(me.id, KIT, pricing);
      const choice = pick ?? (await offer(me.id, KIT, pricing)).quote.choice ?? undefined;
      const result = await realMoneyService.createCheckout(me, KIT, quoteHash, { ...pricing, choice });
      return { ...result, sessionId: result.url.split('/').pop()! };
    };

    it('offers the club and country shirts with a quote per version, and grants the picked ones', async () => {
      const me = await fan('FC Barcelona', 'GE');
      const kit = await offer(me.id, KIT);
      expect(kit).toMatchObject({ limit: 'club', claimed: false, fanKit: { kind: 'full', club: 'fc-barcelona', country: 'GE' } });
      expect(kit.choices).toHaveLength(6);
      expect(kit.quote.choice).toBe('avatar_jersey_barcelona+avatar_jersey_georgia_retro');
      expect(kit.quote).toMatchObject({ coins: 10_000, totalCoins: 10_000, converted: [], kit: { claim: 'fan_kit_club_fc-barcelona' } });
      expect(kit.quote.items).toHaveLength(4);
      // The celebration and the animation don't change from one look to the next.
      expect((await offer(me.id, KIT)).quoteHash).toBe(kit.quoteHash);
      expect(kit.contents!.filter((line) => line.line === 'option')).toHaveLength(5);
      expect(kit.contents!.filter((line) => line.line === 'fixed').map((line) => line.slot).sort()).toEqual(['card_animation', 'celebration']);

      const pick = 'avatar_jersey_barcelona_retro+avatar_jersey_georgia_90s';
      const { sessionId, quote } = await buy(me, pick);
      const session = stripe.paid(sessionId);
      await fulfil(session);
      await fulfil(session);
      expect(await coins(me.id)).toBe(10_000);
      for (const item of quote.items) expect(await qty(me.id, item.slug)).toBe(1);
      expect(await qty(me.id, 'avatar_jersey_barcelona_retro')).toBe(1);
      expect(await qty(me.id, 'avatar_jersey_barcelona')).toBe(0);
      expect(await claimRow(me.id, 'fan_kit_club_fc-barcelona')).toMatchObject({ status: 'granted' });

      // Once per club: this one is used, another club's kit is new and has another celebration and animation.
      const again = await offer(me.id, KIT);
      expect(again.claimed).toBe(true);
      await expect(realMoneyService.createCheckout(me, KIT, again.quoteHash, { ...US, choice: again.quote.choice })).rejects.toMatchObject({ statusCode: 409, code: 'already_claimed' });
      await db.sql`UPDATE users SET favorite_club = 'Chelsea FC' WHERE id = ${me.id}`;
      const next = await offer(me.id, KIT);
      expect(next).toMatchObject({ claimed: false, fanKit: { club: 'chelsea' } });
      const extras = (q: typeof quote) => q.items.filter((i) => i.from === 'extra').map((i) => i.slug);
      expect(extras(next.quote).some((slug) => extras(quote).includes(slug))).toBe(false);
    });

    it('a shirt already owned pays nothing: the other version is shown first, and it is left out when picked', async () => {
      const me = await fan('Liverpool FC', 'GB');
      await grant(me.id, 'avatar_jersey_liverpool');
      await grant(me.id, 'avatar_jersey_england_home');
      const kit = await offer(me.id, KIT);
      expect(kit.fanKit!.slots.map((slot) => slot.options.map((o) => o.owned))).toEqual([[true, false], [true], [false], [false], [false]]);
      expect(kit.quote.choice).toBe('avatar_jersey_liverpool_retro');
      expect(kit.quote.items.filter((i) => i.type === 'avatar').map((i) => i.slug)).toEqual(['avatar_jersey_liverpool_retro', 'avatar_jersey_scotland', 'avatar_jersey_wales', 'avatar_jersey_northern_ireland']);
      const same = kit.choices!.find((c) => c.slug === 'avatar_jersey_liverpool')!;
      expect(same.quote).toMatchObject({ converted: [], totalCoins: 10_000 });
      const { sessionId } = await buy(me, 'avatar_jersey_liverpool');
      await fulfil(stripe.paid(sessionId));
      expect(await coins(me.id)).toBe(10_000);
      expect(await qty(me.id, 'avatar_jersey_liverpool')).toBe(1);
      expect(await qty(me.id, 'avatar_jersey_wales')).toBe(1);
    });

    it('a shirt bought with coins while the payment was open is paid back as coins', async () => {
      const me = await fan('Celtic', 'NG');
      const { sessionId } = await buy(me);
      await grant(me.id, 'avatar_jersey_celtic');
      await fulfil(stripe.paid(sessionId));
      expect(await coins(me.id)).toBe(17_500);
    });

    // The four home nations' shirts, in every UK kit.
    const HOME = ['avatar_jersey_england_home', 'avatar_jersey_scotland', 'avatar_jersey_wales', 'avatar_jersey_northern_ireland'];

    /** Another kit's checkout with the ones before still open: the Store closes those, so they are put out of its sight meanwhile. */
    const buyBeside = async (me: Buyer) => {
      const open = await db.sql<Array<{ id: string }>>`UPDATE store_purchases SET status = 'failed' WHERE user_id = ${me.id} AND status = 'pending' RETURNING id`;
      const next = await buy(me);
      await db.sql`UPDATE store_purchases SET status = 'pending' WHERE id = ANY(${open.map((row) => row.id)}::uuid[])`;
      return next;
    };

    it('one kit can be open at a time: another club\'s closes the one before, which can no longer be paid and frees its club', async () => {
      const me = await fan('Celtic', 'GB');
      const first = await buy(me);
      await db.sql`UPDATE users SET favorite_club = 'Arsenal' WHERE id = ${me.id}`;
      const second = await buy(me);
      expect((await purchase(first.sessionId)).status).toBe('failed');
      expect(await claimRow(me.id, 'fan_kit_club_celtic')).toBeNull();
      await fulfil(stripe.paid(second.sessionId));
      expect(await claimRow(me.id, 'fan_kit_club_arsenal')).toMatchObject({ status: 'granted' });
      await db.sql`UPDATE users SET favorite_club = 'Celtic' WHERE id = ${me.id}`;
      const kit = await offer(me.id, KIT);
      expect(kit.claimed).toBe(false);
      expect(kit.quote.items.some((item) => HOME.includes(item.slug))).toBe(false);
    });

    /** Two kits may draw the same celebration or animation: the second one's is paid as coins. */
    const extrasPaid = async (sessionId: string) =>
      ((await purchase(sessionId)).grant_result as { converted: { slug: string; coins: number }[] }).converted.filter((c) => !c.slug.startsWith('avatar_')).reduce((sum, c) => sum + c.coins, 0);

    it('two kits paid at once never pay out the shirts they share', async () => {
      const me = await fan(null, 'GB');
      const nations = await buy(me);
      await db.sql`UPDATE users SET favorite_club = 'Celtic' WHERE id = ${me.id}`;
      const club = await buyBeside(me);
      await fulfil(stripe.paid(nations.sessionId));
      await fulfil(stripe.paid(club.sessionId));
      expect(await coins(me.id)).toBe(20_000 + (await extrasPaid(club.sessionId)));
      expect(await qty(me.id, 'avatar_jersey_celtic')).toBe(1);
      expect((await purchase(club.sessionId)).grant_result).toMatchObject({ skipped: expect.arrayContaining(['avatar_jersey_wales']) });
    });

    /** A UK player's two kits, open at once: the country's alone and Celtic's, both holding the four home nations' shirts. */
    const twoKits = async (startCoins = 0) => {
      const me = await fan(null, 'GB', startCoins);
      const nations = await buy(me);
      await db.sql`UPDATE users SET favorite_club = 'Celtic' WHERE id = ${me.id}`;
      return { me, nations, club: await buyBeside(me) };
    };
    const refund = async (session: ReturnType<typeof stripe.paid>) => {
      const pi = session.payment_intent as string;
      stripe.refund(pi);
      await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, pi);
    };

    it('shirts bought with coins while two kits were open are paid back once', async () => {
      const { me, nations, club } = await twoKits();
      for (const slug of HOME) await grant(me.id, slug);
      const [first, second] = [stripe.paid(nations.sessionId), stripe.paid(club.sessionId)];
      await fulfil(first);
      expect(await coins(me.id)).toBe(40_000);
      await fulfil(second);
      expect(await coins(me.id)).toBe(50_000 + (await extrasPaid(club.sessionId)));
      // Theirs from the start: refunding both kits leaves them.
      await refund(first);
      await refund(second);
      for (const slug of HOME) expect(await qty(me.id, slug)).toBe(1);
      expect(await coins(me.id)).toBe(0);
    });

    it.each([['the first', true], ['the second', false]])('refunding %s of two kits leaves the shirts they share; refunding both takes them', async (_name, firstPaidGoesFirst) => {
      const { me, nations, club } = await twoKits();
      const [first, second] = [stripe.paid(nations.sessionId), stripe.paid(club.sessionId)];
      await fulfil(first);
      await fulfil(second);
      const order = firstPaidGoesFirst ? [first, second] : [second, first];
      await refund(order[0]!);
      for (const slug of HOME) expect(await qty(me.id, slug)).toBe(1);
      expect(await qty(me.id, 'avatar_jersey_celtic')).toBe(firstPaidGoesFirst ? 1 : 0);
      await refund(order[1]!);
      for (const slug of [...HOME, 'avatar_jersey_celtic']) expect(await qty(me.id, slug)).toBe(0);
      expect(await coins(me.id)).toBe(0);
    });

    it.each([['the first', true], ['the second', false]])('a dispute over %s of two kits won after the other was refunded gives back the shirts they share, once', async (_name, firstDisputed) => {
      const { me, nations, club } = await twoKits();
      const [one, two] = [stripe.paid(nations.sessionId), stripe.paid(club.sessionId)];
      await fulfil(one);
      await fulfil(two);
      const [disputed, refunded] = firstDisputed ? [one, two] : [two, one];
      const dispute = stripe.dispute(disputed.payment_intent as string, 'lost');
      const closed = () => realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.dispute.closed' }, disputed.payment_intent as string);
      await closed();
      await refund(refunded);
      for (const slug of HOME) expect(await qty(me.id, slug)).toBe(0);
      dispute.status = 'won';
      await closed();
      for (const slug of HOME) expect(await qty(me.id, slug)).toBe(1);
      expect(await coins(me.id)).toBe(10_000 + (firstDisputed ? 0 : await extrasPaid(club.sessionId)));
    });

    const disputeOf = (session: ReturnType<typeof stripe.paid>) => {
      const pi = session.payment_intent as string;
      const dispute = stripe.dispute(pi, 'lost');
      const settle = async (status: 'lost' | 'won') => {
        dispute.status = status;
        await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.dispute.closed' }, pi);
      };
      return settle;
    };

    /** As the Store sells one: only to who does not have it, and with its receipt. */
    const buyWithCoins = async (me: Buyer, slug: string) => {
      await db.sql`UPDATE users SET coins = coins - 10000 WHERE id = ${me.id}`;
      await grant(me.id, slug);
      await db.sql`INSERT INTO store_purchases (user_id, product_id, status, amount_cents, currency, fulfilled_at) SELECT ${me.id}, id, 'completed', 10000, 'coins', now() FROM store_products WHERE slug = ${slug}`;
    };

    it('whatever is paid, bought, disputed and refunded in whatever order: in the end the bought shirts are there, the kits are not, and the coins add up', async () => {
      const CLUBS = [null, 'Celtic', 'Arsenal'];
      for (let round = 0; round < Number(process.env.KIT_ROUNDS ?? 25); round += 1) {
        let seed = 7919 * (round + 1);
        const dice = (sides: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % sides; };
        const START = 1_000_000;
        const me = await fan(null, 'GB', START);
        const kits: { session: ReturnType<typeof stripe.paid>; paid: boolean; lost: boolean; dispute: ((status: 'lost' | 'won') => Promise<void>) | null }[] = [];
        for (const club of CLUBS) {
          await db.sql`UPDATE users SET favorite_club = ${club} WHERE id = ${me.id}`;
          kits.push({ session: stripe.paid((await buyBeside(me)).sessionId), paid: false, lost: false, dispute: null });
        }
        const mine = new Set<string>();
        const log: string[] = [];
        for (let step = 0; step < 14; step += 1) {
          const at = dice(3);
          const kit = kits[at]!;
          const slug = HOME[dice(HOME.length)]!;
          switch (dice(3)) {
            case 0:
              if (mine.has(slug) || (await qty(me.id, slug)) > 0) break;
              log.push(`buy ${slug}`);
              await buyWithCoins(me, slug);
              mine.add(slug);
              break;
            case 1:
              if (kit.paid) break;
              log.push(`pay ${at}`);
              await fulfil(kit.session);
              kit.paid = true;
              break;
            default:
              if (!kit.paid) break;
              kit.dispute ??= disputeOf(kit.session);
              kit.lost = !kit.lost;
              log.push(`${kit.lost ? 'lose' : 'win back'} ${at}`);
              await kit.dispute(kit.lost ? 'lost' : 'won');
          }
          for (const own of mine) expect(await qty(me.id, own), `${own} after ${log.join(', ')}`).toBe(1);
          if (kits.some((entry) => entry.paid && !entry.lost)) for (const home of HOME) expect(await qty(me.id, home), `${home} after ${log.join(', ')}`).toBe(1);
        }
        for (const kit of kits) {
          if (!kit.paid || kit.lost) continue;
          kit.dispute ??= disputeOf(kit.session);
          await kit.dispute('lost');
        }
        for (const home of HOME) expect(await qty(me.id, home), `${home} at the end of ${log.join(', ')}`).toBe(mine.has(home) ? 1 : 0);
        expect(await coins(me.id), `coins at the end of ${log.join(', ')}`).toBe(START - 10_000 * mine.size);
      }
    }, 240_000);

    it('two kits that drew the same celebration pay for it once, whether or not the first was disputed in between', async () => {
      const paidOut = async (disputed: boolean) => {
        const me = await fan(null, 'GB', 100_000);
        await db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) SELECT ${me.id}, id, 1 FROM store_products
          WHERE type = 'cosmetic' AND is_active AND metadata->>'slot' IN ('celebration', 'card_animation') AND slug NOT IN ('zm_cel_aeroplane', 'card_anim_flex')`;
        const a = await buy(me);
        await db.sql`UPDATE users SET favorite_club = 'Celtic' WHERE id = ${me.id}`;
        const b = await buyBeside(me);
        const [first, second] = [stripe.paid(a.sessionId), stripe.paid(b.sessionId)];
        await fulfil(first);
        const dispute = disputeOf(first);
        if (disputed) await dispute('lost');
        await fulfil(second);
        if (disputed) await dispute('won');
        expect(await qty(me.id, 'zm_cel_aeroplane')).toBe(1);
        return coins(me.id);
      };
      const plain = await paidOut(false);
      expect(plain).toBeGreaterThan(120_000);
      expect(await paidOut(true)).toBe(plain);
    });

    it('a bundle bought with coins keeps only what it gave: a celebration the kit had given goes with the kit', async () => {
      const me = await fan('Celtic', 'NG', 100_000);
      const { sessionId, quote } = await buy(me);
      const session = stripe.paid(sessionId);
      await fulfil(session);
      const drawn = quote.items.find((item) => item.slug.startsWith('zm_cel_'))!.slug;
      const other = drawn === 'zm_cel_heart' ? 'zm_cel_shaka' : 'zm_cel_heart';
      await grant(me.id, other);
      const [bundle] = await db.sql<Array<{ id: string }>>`INSERT INTO store_purchases (user_id, product_id, status, amount_cents, currency, fulfilled_at)
        SELECT ${me.id}, id, 'completed', 2250, 'coins', now() FROM store_products WHERE slug = 'zm_bundle_party_moves' RETURNING id`;
      await db.sql`INSERT INTO store_transaction_logs (event_type, outcome, purchase_id, user_id, inventory_delta) VALUES ('fulfillment_succeeded', 'success', ${bundle!.id}, ${me.id}, ${db.sql.json({ [other]: 1 })})`;
      await refund(session);
      expect(await qty(me.id, drawn)).toBe(0);
      expect(await qty(me.id, other)).toBe(1);
    });

    it('shirts bought with coins between two kits are paid out once, also when a dispute over the first is won later', async () => {
      const { me, nations, club } = await twoKits(100_000);
      const [first, second] = [stripe.paid(nations.sessionId), stripe.paid(club.sessionId)];
      await fulfil(first);
      const dispute = disputeOf(first);
      await dispute('lost');
      for (const slug of HOME) await buyWithCoins(me, slug);
      await fulfil(second);
      const before = await coins(me.id);
      await dispute('won');
      // (A celebration or animation both had drawn came with the second meanwhile: the first one's is paid.)
      const twice = nations.quote.items.filter((item) => item.from === 'extra' && club.quote.items.some((other) => other.slug === item.slug)).reduce((sum, item) => sum + item.value, 0);
      expect(await coins(me.id)).toBe(before + 10_000 + twice);
      for (const slug of HOME) expect(await qty(me.id, slug)).toBe(1);
    });

    it('shirts bought with coins after both kits were reversed stay when the one won back is refunded in the end', async () => {
      const { me, nations, club } = await twoKits(100_000);
      const [first, second] = [stripe.paid(nations.sessionId), stripe.paid(club.sessionId)];
      await fulfil(first);
      await fulfil(second);
      const dispute = disputeOf(first);
      await dispute('lost');
      await refund(second);
      for (const slug of HOME) await buyWithCoins(me, slug);
      await dispute('won');
      await refund(first);
      for (const slug of HOME) expect(await qty(me.id, slug)).toBe(1);
    });

    it('a changed club refuses the old quote; a payment already open still gives the kit it was for', async () => {
      const me = await fan('Arsenal', 'BR');
      const old = await offer(me.id, KIT);
      const { sessionId, quote } = await buy(me);
      await db.sql`UPDATE users SET favorite_club = 'Celtic' WHERE id = ${me.id}`;
      await expect(realMoneyService.createCheckout(me, KIT, old.quoteHash, { ...US, choice: old.quote.choice })).rejects.toMatchObject({ statusCode: 409, code: 'price_changed' });
      await expect(realMoneyService.createCheckout(me, KIT, old.quoteHash, { ...US, choice: 'avatar_jersey_brazil' })).rejects.toMatchObject({ statusCode: 409, code: 'price_changed' });
      await fulfil(stripe.paid(sessionId));
      for (const item of quote.items) expect(await qty(me.id, item.slug)).toBe(1);
      expect(await claimRow(me.id, 'fan_kit_club_arsenal')).toMatchObject({ status: 'granted' });
      expect(await offer(me.id, KIT)).toMatchObject({ claimed: false });
    });

    it('a newer checkout for the same club replaces the open one, which can no longer be paid', async () => {
      const me = await fan('Chelsea', 'TR');
      const first = await buy(me);
      const second = await buy(me, 'avatar_jersey_chelsea_retro+avatar_jersey_turkey_retro');
      expect((await purchase(first.sessionId)).status).toBe('failed');
      await fulfil(stripe.paid(second.sessionId));
      expect(await qty(me.id, 'avatar_jersey_chelsea_retro')).toBe(1);
      expect(await coins(me.id)).toBe(10_000);
    });

    it('works at the reduced price, and a full refund takes the shirts and coins back while the claim stays used', async () => {
      const me = await fan('Galatasaray', 'GE');
      const { sessionId, quote } = await buy(me, undefined, GE);
      expect(quote).toMatchObject({ tier: 'reduced', priceCents: 299 });
      const session = stripe.authorized(sessionId, 'GE');
      await settle(session);
      expect(await coins(me.id)).toBe(10_000);
      expect(await qty(me.id, quote.items[0]!.slug)).toBe(1);
      const pi = session.payment_intent as string;
      stripe.refund(pi);
      await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, pi);
      expect(await coins(me.id)).toBe(0);
      for (const item of quote.items) expect(await qty(me.id, item.slug)).toBe(0);
      expect(await offer(me.id, KIT, GE)).toMatchObject({ claimed: true, claimRefunded: true });
    });

    it('has a launch price until its day, then the lasting one; a checkout opened before pays what it showed', async () => {
      const launch = async (until: string) => db.sql`UPDATE store_products SET metadata = metadata || ${db.sql.json({ launch: { priceCents: 299, reducedPriceCents: 199, until } })} WHERE slug = ${KIT}`;
      try {
        const me = await fan('Juventus', 'GE');
        const until = new Date(Date.now() + 60_000).toISOString();
        await launch(until);
        expect(await offer(me.id, KIT)).toMatchObject({ quote: { priceCents: 299 }, standardPriceCents: 299, launch: { until, thenPriceCents: 499 } });
        expect(await offer(me.id, KIT, GE)).toMatchObject({ quote: { priceCents: 199 }, launch: { thenPriceCents: 299 } });
        const seen = await offer(me.id, KIT);
        const { sessionId } = await buy(me);
        await launch(new Date(Date.now() - 1_000).toISOString());
        await fulfil(stripe.paid(sessionId));
        expect(await coins(me.id)).toBe(10_000);
        const other = await fan('Juventus', 'GE');
        const late = await offer(other.id, KIT);
        expect(late.quote.priceCents).toBe(499);
        expect(late.launch).toBeUndefined();
        await expect(realMoneyService.createCheckout(me, KIT, seen.quoteHash, { ...US, choice: seen.quote.choice })).rejects.toMatchObject({ statusCode: 409 });
      } finally {
        await db.sql`UPDATE store_products SET metadata = metadata - 'launch' WHERE slug = ${KIT}`;
      }
    });

    it('never holds one of the Toxic Cards', async () => {
      const me = await fan('Celtic', 'NG');
      await db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) SELECT ${me.id}, id, 1 FROM store_products WHERE type = 'cosmetic' AND metadata->>'slot' = 'celebration' AND is_active AND metadata->>'pack' IS NULL`;
      const kit = await offer(me.id, KIT);
      expect(kit.contents!.some((line) => /^zm_cel_(binday|funeral|selfie|nap|clown)$/.test(line.slug))).toBe(false);
      expect(kit.quote.converted).toHaveLength(1);
    });

    it('someone who owns every celebration is paid coins for the one inside', async () => {
      const me = await fan('Celtic', 'NG');
      await db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) SELECT ${me.id}, id, 1 FROM store_products WHERE type = 'cosmetic' AND metadata->>'slot' = 'celebration' AND is_active`;
      const { quote } = await offer(me.id, KIT);
      expect(quote.converted).toHaveLength(1);
      expect(quote.totalCoins).toBe(10_000 + quote.converted[0]!.coins);
    });
  });

  describe('Star Packs for money (12-30 and 12-31: what was bought then is still honoured and refunded)', () => {
    const PACK = 's3_star_samba_magic';
    const packed = async (slug = PACK) => (await db.sql<Array<{ slug: string }>>`
      SELECT line->>'slug' AS slug FROM store_products pack, jsonb_array_elements(pack.metadata->'contents') AS line WHERE pack.slug = ${slug}`).map((row) => row.slug);
    const mine = async (userId: string, slug = PACK, pricing: { country: string | null } = US) => {
      const found = (await realMoneyService.listStarPacks(userId, pricing)).offers.find((o) => o.slug === slug);
      if (!found) throw new Error(`no Star Pack ${slug}`);
      return found;
    };
    const buy = async (me: Buyer, slug = PACK) => realMoneyService.createCheckout(me, slug, (await mine(me.id, slug)).quoteHash, US);
    // As they were sold before they cost coins.
    beforeAll(() => db.sql`UPDATE store_products SET is_active = true, metadata = metadata - 'coinPrice' WHERE metadata->>'starPack' = 'true'`);
    afterAll(() => db.sql`UPDATE store_products SET is_active = false, metadata = metadata || '{"coinPrice":25000}'::jsonb WHERE metadata->>'starPack' = 'true'`);

    it('lists every pack with its price here, apart from the other offers and the catalogue', async () => {
      const me = await user();
      const { offers, tier } = await realMoneyService.listStarPacks(me.id, US);
      expect(tier).toBe('standard');
      expect(offers).toHaveLength(30);
      for (const pack of offers) {
        expect(pack).toEqual({ slug: pack.slug, priceCents: 499, standardPriceCents: 499, quoteHash: expect.stringMatching(/^[0-9a-f]{64}$/), coinPrice: null, claimed: false, claimRefunded: false });
      }
      expect((await mine(me.id, PACK, GE)).priceCents).toBe(299);
      expect((await realMoneyService.listOffers(me.id, US)).offers.some((o) => o.slug.startsWith('s3_star_'))).toBe(false);
      expect((await storeService.listProducts()).items.some((p) => p.slug.includes('star_samba_magic'))).toBe(false);
    });

    it('says whose packs come first: a club no Fan Kit has included', async () => {
      const me = await user();
      await db.sql`INSERT INTO leaderboard_club_aliases (alias, club_id) VALUES ('star test club', 'star-test-club') ON CONFLICT DO NOTHING`;
      await db.sql`UPDATE users SET favorite_club = 'Star Test Club', country = 'TR' WHERE id = ${me.id}`;
      expect(await realMoneyService.listStarPacks(me.id, US)).toMatchObject({ club: 'star-test-club', country: 'TR' });
      await db.sql`DELETE FROM leaderboard_club_aliases WHERE alias = 'star test club'`;
    });

    it('no item is in two packs, sold for coins, or on sale by itself', async () => {
      const [row] = await db.sql<Array<{ lines: number; items: number; active: number }>>`
        SELECT count(*)::int AS lines, count(DISTINCT p.slug)::int AS items, (count(*) FILTER (WHERE p.is_active))::int AS active
        FROM store_products pack, jsonb_array_elements(pack.metadata->'contents') AS line JOIN store_products p ON p.slug = line->>'slug'
        WHERE pack.metadata->>'starPack' = 'true' AND p.metadata->>'buyVia' = 'star_packs' AND p.metadata->>'pack' = pack.metadata->>'chestId'`;
      expect(row!.items).toBe(row!.lines);
      expect(row!.items).toBeGreaterThan(200);
      expect(row!.active).toBe(0);
      const me = await user(1_000_000);
      for (const slug of await packed()) await expect(storeService.purchaseWithCoins(me.id, slug, { requestId: randomUUID(), maxPrice: 100_000 })).rejects.toThrow();
      expect(await coins(me.id)).toBe(1_000_000);
    });

    it('gives the whole look once, to wear at once; a refund takes it off and back', async () => {
      const { usersService } = await import('../../src/modules/users/users.service.js');
      const { zoneItemsService } = await import('../../src/modules/zone-items/zone-items.service.js');
      const me = await user(700);
      const { sessionId } = await buy(me);
      const session = stripe.paid(sessionId);
      await fulfil(session);
      await fulfil(session);
      for (const slug of await packed()) expect(await qty(me.id, slug)).toBe(1);
      expect(await coins(me.id)).toBe(700);
      expect(await mine(me.id)).toMatchObject({ claimed: true, claimRefunded: false });
      await expect(realMoneyService.createCheckout(me, PACK, (await mine(me.id)).quoteHash, US)).rejects.toMatchObject({ statusCode: 409, code: 'already_claimed' });

      const look = { skin: 'skin_male_white', hair: 'hair_star_samba_magic', jersey: 'jersey_star_samba_magic_2', boots: 'boots_star_samba_magic' };
      await usersService.updateProfile(me.id, { avatarCustomization: look } as never);
      await zoneItemsService.setLoadout(me.id, { celebration: 'star_samba_magic', ball: 'star_samba_magic' } as never);

      stripe.refund(session.payment_intent as string);
      await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, session.payment_intent as string);
      for (const slug of await packed()) expect(await qty(me.id, slug)).toBe(0);
      const [after] = await db.sql<Array<{ avatar_customization: Record<string, string> }>>`SELECT avatar_customization FROM users WHERE id = ${me.id}`;
      expect(after!.avatar_customization).toMatchObject({ skin: 'skin_male_white' });
      for (const slot of ['hair', 'jersey', 'boots']) expect(after!.avatar_customization[slot]).toBeUndefined();
      expect(await mine(me.id)).toMatchObject({ claimed: true, claimRefunded: true });
    });

    it('a refund that lands while the look is being put on is not undone by it', async () => {
      const { usersService } = await import('../../src/modules/users/users.service.js');
      const { usersRepo } = await import('../../src/modules/users/users.repo.js');
      const me = await user();
      const { sessionId } = await buy(me);
      const session = stripe.paid(sessionId);
      await fulfil(session);
      const look = { skin: 'skin_male_white', hair: 'hair_star_samba_magic', jersey: 'jersey_star_samba_magic_1', boots: 'boots_star_samba_magic' };
      const stored = async (id: string) => (await db.sql<Array<{ avatar_customization: Record<string, string> | null }>>`SELECT avatar_customization FROM users WHERE id = ${id}`)[0]!.avatar_customization ?? {};
      const refund = (of: typeof session) => {
        stripe.refund(of.payment_intent as string);
        return realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, of.payment_intent as string);
      };
      // Owned when the request was checked, refunded before it is written: refused.
      const check = usersRepo.unownedPackPartsInTx.bind(usersRepo);
      const spy = vi.spyOn(usersRepo, 'unownedPackPartsInTx').mockImplementationOnce(async (...args) => {
        await refund(session);
        return check(...args);
      });
      await expect(usersService.updateProfile(me.id, { avatarCustomization: look } as never)).rejects.toMatchObject({ statusCode: 400 });
      spy.mockRestore();
      expect(Object.values(await stored(me.id)).join()).not.toContain('_star_');
      // Nothing of a refused save stays: a new name sent with it neither.
      const third = await user();
      await fulfil(stripe.paid((await buy(third)).sessionId));
      const nameOf = async () => (await db.sql<Array<{ nickname: string }>>`SELECT nickname FROM users WHERE id = ${third.id}`)[0]!.nickname;
      const name = await nameOf();
      const refused = vi.spyOn(usersRepo, 'unownedPackPartsInTx').mockResolvedValueOnce([{ slot: 'hair', partId: look.hair }]);
      await expect(usersService.updateProfile(third.id, { nickname: `sp${randomUUID().slice(0, 8)}`, avatarCustomization: look } as never)).rejects.toMatchObject({ statusCode: 400 });
      refused.mockRestore();
      expect(await nameOf()).toBe(name);
      // Both at once, whichever the database serves first.
      for (let round = 0; round < 6; round += 1) {
        const other = await user();
        const bought = stripe.paid((await buy(other)).sessionId);
        await fulfil(bought);
        await Promise.all([usersService.updateProfile(other.id, { avatarCustomization: look } as never).catch(() => null), refund(bought)]);
        expect(Object.values(await stored(other.id)).join()).not.toContain('_star_');
      }
    });

    it("Stripe's page names the pack and what is in it in the buyer's language, each shirt by its team", async () => {
      const me = await user();
      const { sessionId } = await realMoneyService.createCheckout(me, PACK, (await mine(me.id)).quoteHash, { ...US, locale: 'es' });
      const params = stripe.sessions.get(sessionId)!.params as unknown as { line_items: Array<{ price_data: { product_data: { name: string; description: string } } }> };
      const { name, description } = params.line_items[0]!.price_data.product_data;
      expect(name).toBe('Magia de samba');
      expect(description).toBe('Peinado · Camiseta 10 (Barcelona) · Camiseta 10 (Brasil) · Botas · Celebración · Balón · Estadio');
    });

    it('two packs side by side: neither takes from the other', async () => {
      const me = await user();
      const other = 's3_star_little_genius';
      const [first, second] = [await buy(me), await buy(me, other)];
      await fulfil(stripe.paid(second.sessionId));
      const session = stripe.paid(first.sessionId);
      await fulfil(session);
      stripe.refund(session.payment_intent as string);
      await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, session.payment_intent as string);
      for (const slug of await packed(other)) expect(await qty(me.id, slug)).toBe(1);
      for (const slug of await packed()) expect(await qty(me.id, slug)).toBe(0);
    });

    it('one broken row is left out, the other packs are still sold', async () => {
      const me = await user();
      const [row] = await db.sql<Array<{ metadata: Record<string, unknown> }>>`SELECT metadata FROM store_products WHERE slug = ${PACK}`;
      const { skipOwned: _, ...broken } = row!.metadata;
      await db.sql`UPDATE store_products SET metadata = ${db.sql.json(broken as never)} WHERE slug = ${PACK}`;
      try {
        const { offers } = await realMoneyService.listStarPacks(me.id, US);
        expect(offers).toHaveLength(29);
      } finally {
        await db.sql`UPDATE store_products SET metadata = ${db.sql.json(row!.metadata as never)} WHERE slug = ${PACK}`;
      }
    });

    it('an item is never sold inside a bundle that is not its own', async () => {
      const me = await user();
      const [row] = await db.sql<Array<{ metadata: Record<string, unknown> }>>`SELECT metadata FROM store_products WHERE slug = ${PACK}`;
      await db.sql`UPDATE store_products SET metadata = ${db.sql.json({ ...row!.metadata, contents: [{ slug: 'avatar_hair_star_little_genius', quantity: 1 }] } as never)} WHERE slug = ${PACK}`;
      try {
        expect((await realMoneyService.listStarPacks(me.id, US)).offers.some((o) => o.slug === PACK)).toBe(false);
      } finally {
        await db.sql`UPDATE store_products SET metadata = ${db.sql.json(row!.metadata as never)} WHERE slug = ${PACK}`;
      }
    });
  });

  describe('Star Outfits (owner 12-31: the Star Packs, 25,000 coins each, once per account, never for money)', () => {
    const PACK = 's3_star_samba_magic';
    const PRICE = 25_000;
    const packed = async (slug = PACK) => (await db.sql<Array<{ slug: string }>>`
      SELECT line->>'slug' AS slug FROM store_products pack, jsonb_array_elements(pack.metadata->'contents') AS line WHERE pack.slug = ${slug}`).map((row) => row.slug);
    const mine = async (userId: string, slug = PACK) => (await realMoneyService.listStarPacks(userId, US)).offers.find((o) => o.slug === slug)!;
    const buy = (userId: string, options: { requestId?: string; maxPrice?: number } = {}, slug = PACK) =>
      storeService.purchaseWithCoins(userId, slug, { requestId: randomUUID(), maxPrice: PRICE, ...options });
    const setPrice = (price: number | null) => (price === null
      ? db.sql`UPDATE store_products SET metadata = metadata - 'coinPrice' WHERE slug = ${PACK}`
      : db.sql`UPDATE store_products SET metadata = metadata || ${db.sql.json({ coinPrice: price })} WHERE slug = ${PACK}`);
    beforeAll(() => db.sql`UPDATE store_products SET is_active = true WHERE metadata->>'starPack' = 'true'`);
    afterAll(() => db.sql`UPDATE store_products SET is_active = false WHERE metadata->>'starPack' = 'true'`);

    it('lists all 30 at their price in coins, also while nothing is sold for money', async () => {
      const me = await user();
      const { offers } = await realMoneyService.listStarPacks(me.id, US);
      expect(offers).toHaveLength(30);
      expect(new Set(offers.map((o) => o.coinPrice))).toEqual(new Set([PRICE]));
      const real = config.REAL_MONEY_ENABLED;
      (config as { REAL_MONEY_ENABLED: boolean }).REAL_MONEY_ENABLED = false;
      try {
        expect((await realMoneyService.listStarPacks(me.id, US)).offers).toHaveLength(30);
      } finally {
        (config as { REAL_MONEY_ENABLED: boolean }).REAL_MONEY_ENABLED = real;
      }
    });

    it('takes the coins and gives the whole look; the same request again charges nothing', async () => {
      const { usersService } = await import('../../src/modules/users/users.service.js');
      const me = await user(30_000);
      const requestId = randomUUID();
      const bought = await buy(me.id, { requestId });
      expect(bought.receipt).toMatchObject({ productSlug: PACK, coinsSpent: PRICE, replayed: false });
      expect(Object.keys(bought.receipt!.granted).sort()).toEqual((await packed()).sort());
      expect(await coins(me.id)).toBe(5_000);
      for (const slug of await packed()) expect(await qty(me.id, slug)).toBe(1);
      expect((await buy(me.id, { requestId })).receipt).toMatchObject({ coinsSpent: PRICE, replayed: true });
      expect(await coins(me.id)).toBe(5_000);
      expect(await mine(me.id)).toMatchObject({ claimed: true, claimRefunded: false });
      expect((await mine(me.id, 's3_star_little_genius')).claimed).toBe(false);
      await usersService.updateProfile(me.id, { avatarCustomization: { skin: 'skin_male_white', hair: 'hair_star_samba_magic', jersey: 'jersey_star_samba_magic_2', boots: 'boots_star_samba_magic' } } as never);
    });

    it('two taps at once: one pays, the other finds it owned', async () => {
      const me = await user(100_000);
      const results = await Promise.allSettled([buy(me.id), buy(me.id)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409, code: 'already_owned' });
      expect(await coins(me.id)).toBe(75_000);
    });

    it('nothing is taken when it cannot be bought: too few coins, a higher price, no request id, off sale', async () => {
      const poor = await user(PRICE - 1);
      await expect(buy(poor.id)).rejects.toMatchObject({ statusCode: 400 });
      expect(await coins(poor.id)).toBe(PRICE - 1);
      const me = await user(100_000);
      await expect(buy(me.id, { maxPrice: PRICE - 1 })).rejects.toMatchObject({ statusCode: 409, code: 'price_changed' });
      await expect(buy(me.id, { requestId: undefined })).rejects.toMatchObject({ statusCode: 400 });
      await db.sql`UPDATE store_products SET is_active = false WHERE slug = ${PACK}`;
      try {
        await expect(buy(me.id)).rejects.toMatchObject({ statusCode: 404 });
      } finally {
        await db.sql`UPDATE store_products SET is_active = true WHERE slug = ${PACK}`;
      }
      expect(await coins(me.id)).toBe(100_000);
      for (const slug of await packed()) expect(await qty(me.id, slug)).toBe(0);
    });

    it('no checkout for money opens; one opened before and paid after it was bought for coins is refunded', async () => {
      const me = await user(PRICE);
      await setPrice(null);
      let sessionId: string;
      try {
        ({ sessionId } = await realMoneyService.createCheckout(me, PACK, (await mine(me.id)).quoteHash, US));
      } finally {
        await setPrice(PRICE);
      }
      const old = oldCatalogue.enabled;
      oldCatalogue.enabled = false;
      try {
        await expect(realMoneyService.createCheckout(me, PACK, (await mine(me.id)).quoteHash, US)).rejects.toMatchObject({ statusCode: 404 });
      } finally {
        oldCatalogue.enabled = old;
      }
      await buy(me.id);
      const late = stripe.paid(sessionId);
      await fulfil(late);
      expect((await purchase(sessionId)).grant_result).toMatchObject({ duplicateOf: expect.any(String), items: [] });
      expect(stripe.refunds.get(late.payment_intent as string)).toHaveLength(1);
      for (const slug of await packed()) expect(await qty(me.id, slug)).toBe(1);
      expect(await coins(me.id)).toBe(0);
      expect(await mine(me.id)).toMatchObject({ claimed: true, claimRefunded: false });
    });

    it('bought once is bought for good, also when the pack holds something they do not have', async () => {
      const me = await user(100_000);
      await buy(me.id);
      // As after the pack gets another item.
      const [other] = await packed();
      await db.sql`DELETE FROM user_inventory WHERE user_id = ${me.id} AND product_id = (SELECT id FROM store_products WHERE slug = ${other!})`;
      expect((await mine(me.id)).claimed).toBe(true);
      await expect(buy(me.id)).rejects.toMatchObject({ statusCode: 409, code: 'already_claimed' });
      expect(await coins(me.id)).toBe(75_000);
    });

    it('bought for money and refunded: not sold again for coins either', async () => {
      const me = await user(100_000);
      await setPrice(null);
      let sessionId: string;
      try {
        ({ sessionId } = await realMoneyService.createCheckout(me, PACK, (await mine(me.id)).quoteHash, US));
      } finally {
        await setPrice(PRICE);
      }
      const session = stripe.paid(sessionId);
      await fulfil(session);
      await expect(buy(me.id)).rejects.toMatchObject({ statusCode: 409, code: 'already_owned' });
      stripe.refund(session.payment_intent as string);
      await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, session.payment_intent as string);
      expect(await mine(me.id)).toMatchObject({ claimed: true, claimRefunded: true });
      await expect(buy(me.id)).rejects.toMatchObject({ statusCode: 409, code: 'already_claimed' });
      expect(await coins(me.id)).toBe(100_000);
    });
  });

  describe('Toxic Cards (owner 12-26: 17 celebrations and 29 emotes, once per account, what is owned left out)', () => {
    const PACK = 's3_toxic_cards';
    const packed = async () => (await db.sql<Array<{ slug: string }>>`SELECT slug FROM store_products WHERE metadata->>'pack' = 'toxic_cards' AND is_active ORDER BY slug`).map((row) => row.slug);

    it('gives all of it: every celebration for its moment, every emote', async () => {
      const { momentsRepo } = await import('../../src/modules/moments/moments.repo.js');
      const { MOMENTS, DARK_ART_GOALS } = await import('../../src/modules/moments/moments.constants.js');
      const { boughtEmotes } = await import('../../src/modules/emotes/emotes.service.js');
      const { EMOTES, EMOTE_SETS } = await import('../../src/modules/emotes/emotes.constants.js');
      expect(Object.values(EMOTE_SETS).flat().sort()).toEqual([...EMOTES].sort());
      const me = await user(500);
      const pack = await offer(me.id, PACK);
      expect(pack).toMatchObject({ limit: 'account', claimed: false, storeValue: null, storeValueCents: null, quote: { priceCents: 599, coins: 0, totalCoins: 0, converted: [] } });
      expect(pack.contents).toHaveLength(21);
      expect((await offer(me.id, PACK, GE)).quote.priceCents).toBe(349);
      const { sessionId } = await checkout(me, PACK);
      const session = stripe.paid(sessionId);
      await fulfil(session);
      await fulfil(session);
      expect(await coins(me.id)).toBe(500);
      for (const slug of await packed()) expect(await qty(me.id, slug)).toBe(1);
      const owned = new Set((await momentsRepo.owned([me.id])).flatMap((row) => row.ids));
      expect([...new Set([...Object.values(MOMENTS).flat(), ...DARK_ART_GOALS])].filter((id) => !owned.has(id))).toEqual([]);
      expect([...(await boughtEmotes([me.id])).get(me.id)!].sort()).toEqual([...EMOTES].sort());
      expect((await offer(me.id, PACK)).claimed).toBe(true);
      // A full refund takes it all back.
      stripe.refund(session.payment_intent as string);
      await realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, session.payment_intent as string);
      for (const slug of await packed()) expect(await qty(me.id, slug)).toBe(0);
      expect(await coins(me.id)).toBe(500);
    });

    it('leaves out what is owned, also what was bought while paying, and never pays coins for it', async () => {
      const me = await user();
      await grant(me.id, 'zm_cel_funeral');
      const pack = await offer(me.id, PACK);
      expect(pack.quote.items.map((item) => item.slug)).not.toContain('zm_cel_funeral');
      expect(pack.quote.converted).toEqual([]);
      const { sessionId } = await checkout(me, PACK);
      await grant(me.id, 'toxic_emotes_faces');
      await fulfil(stripe.paid(sessionId));
      expect(await coins(me.id)).toBe(0);
      expect((await purchase(sessionId)).grant_result).toMatchObject({ totalCoins: 0, skipped: ['toxic_emotes_faces'] });
      for (const slug of await packed()) expect(await qty(me.id, slug)).toBe(1);
    });

    it('is not sold to someone who owns everything in it; paid all the same, the money goes back', async () => {
      const me = await user();
      const { sessionId, quoteHash } = await checkout(me, PACK);
      for (const slug of await packed()) await grant(me.id, slug);
      const session = stripe.paid(sessionId);
      await fulfil(session);
      expect((await purchase(sessionId)).grant_result).toMatchObject({ nothingLeft: true, items: [], totalCoins: 0 });
      expect(stripe.refunds.get(session.payment_intent as string)).toHaveLength(1);
      const all = await offer(me.id, PACK);
      expect(all).toMatchObject({ claimed: true, storeValue: 0 });
      await expect(realMoneyService.createCheckout(me, PACK, all.quoteHash, US)).rejects.toMatchObject({ statusCode: 409, code: 'already_owned' });
      expect(quoteHash).not.toBe(all.quoteHash);
    });

    it('never sells one of its items for coins, nor lists it (owner 12-30: money only)', async () => {
      const me = await user(200_000);
      const slugs = await packed();
      expect(slugs).toHaveLength(21);
      const listed = new Set((await storeService.listProducts()).items.map((item) => item.slug));
      expect(listed.has(PACK)).toBe(true);
      for (const slug of slugs) {
        expect(listed.has(slug), slug).toBe(false);
        await expect(storeService.purchaseWithCoins(me.id, slug, { requestId: randomUUID() }), slug).rejects.toMatchObject({ statusCode: 409, code: 'earn_only' });
        expect(await qty(me.id, slug)).toBe(0);
      }
      expect(await coins(me.id)).toBe(200_000);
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
