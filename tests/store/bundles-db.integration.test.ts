import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import type Stripe from 'stripe';
import '../setup.js';

/**
 * Season 3 coin bundles (plan W2) on real PostgreSQL. Opt-in, the same database as the real-money suite (a schema copy
 * of the local DB with its store catalogue, 20261205160000-160020 applied), e.g.
 *   REAL_MONEY_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_coins
 * The five seeded bundles are tested at their seeded prices. Mechanics that need odd catalogue rows use invented
 * products. Users, their purchases and every row this file adds are removed afterwards, and the catalogue rows it
 * switches (the cash Starter Kit / Season Set, the bundles' items) are put back as they were. Stripe is a fake.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
vi.mock('../../src/modules/store/stripe.js', () => ({ stripe: { checkout: { sessions: {} } } }));

const url = process.env.REAL_MONEY_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');

const { config } = await import('../../src/core/config.js');
const { storeService } = await import('../../src/modules/store/store.service.js');
const { bundlesService, bundleCharge, bundleClaimKey } = await import('../../src/modules/store/bundles.service.js');
const { realMoneyService, setRealMoneyStripeClientForTests } = await import('../../src/modules/store/real-money.service.js');
const { claimKeyOf } = await import('../../src/modules/store/real-money.js');

const KIT = 's3_bundle_starter_kit';
const SET = 's3_bundle_season_set';
const MOVES = 's3_bundle_matchday_moves';
const TERRACE = 's3_bundle_terrace_kit';
const GOLD = 's3_bundle_golden_night';
const BALLS = ['zm_ball_aztec86', 'zm_ball_tricolour98', 'zm_ball_waves22'];
const US = { country: 'US' };

/** Just enough Stripe for a standard-tier cash checkout of a bundle, paid or left open. */
function fakeStripe() {
  const sessions = new Map<string, { id: string; url: string; status: 'open' | 'complete' | 'expired'; params: Stripe.Checkout.SessionCreateParams; key?: string }>();
  const paid = new Map<string, { amount: number; currency: string }>();
  const client = {
    checkout: {
      sessions: {
        create: vi.fn(async (params: Stripe.Checkout.SessionCreateParams, options?: { idempotencyKey?: string }) => {
          const replay = [...sessions.values()].find((s) => options?.idempotencyKey && s.key === options.idempotencyKey);
          if (replay) return { id: replay.id, url: replay.url };
          const id = `cs_test_${randomUUID().replaceAll('-', '')}`;
          sessions.set(id, { id, url: `https://checkout.stripe.com/c/pay/${id}`, status: 'open', params, key: options?.idempotencyKey });
          return { id, url: `https://checkout.stripe.com/c/pay/${id}` };
        }),
        expire: vi.fn(async (id: string) => {
          sessions.get(id)!.status = 'expired';
          return { id, status: 'expired' };
        }),
        retrieve: vi.fn(async (id: string) => ({ id, status: sessions.get(id)?.status })),
      },
    },
    paymentIntents: {
      retrieve: vi.fn(async (id: string) => {
        const intent = paid.get(id);
        return intent ? { id, status: 'succeeded', amount_received: intent.amount, currency: intent.currency, metadata: {} } : { id, metadata: {} };
      }),
    },
    refunds: { list: vi.fn(), create: vi.fn() },
    disputes: { list: vi.fn() },
  };
  return {
    client,
    paid(id: string): Stripe.Checkout.Session {
      const session = sessions.get(id)!;
      session.status = 'complete';
      const line = session.params.line_items![0].price_data!;
      const pi = `pi_${id.slice(8)}`;
      paid.set(pi, { amount: line.unit_amount!, currency: line.currency });
      return {
        id, object: 'checkout.session', mode: 'payment', payment_status: 'paid', status: 'complete', amount_total: line.unit_amount!,
        currency: line.currency, currency_conversion: null, payment_intent: pi, metadata: session.params.metadata as Record<string, string>,
      } as Stripe.Checkout.Session;
    },
  };
}

describe.skipIf(!url)('Season 3 coin bundles on real Postgres', () => {
  const users: string[] = [];
  const added: string[] = [];
  const restoreActive: Array<{ slug: string; active: boolean }> = [];
  let stripe: ReturnType<typeof fakeStripe>;

  /** Sets a catalogue row's is_active for this file, remembering the first state to put back. */
  const setActive = async (slug: string, active: boolean) => {
    const [row] = await db.sql<Array<{ is_active: boolean }>>`SELECT is_active FROM store_products WHERE slug = ${slug}`;
    if (!row) return;
    if (!restoreActive.some((r) => r.slug === slug)) restoreActive.push({ slug, active: row.is_active });
    await db.sql`UPDATE store_products SET is_active = ${active} WHERE slug = ${slug}`;
  };
  const addProduct = async (slug: string, type: string, price: number, metadata: Record<string, unknown>, active = true, currency = 'coins') => {
    await db.sql`INSERT INTO store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
      VALUES (${slug}, ${type}, ${db.sql.json({ en: slug })}, '{}', ${price}, ${currency}, ${db.sql.json(metadata as never)}, ${active}, 9990)`;
    added.push(slug);
  };

  beforeAll(async () => {
    db.sql = postgres(url!, { max: 10, onnotice: () => undefined });
    config.STRIPE_SUCCESS_URL = 'http://localhost:3000/store?purchase=success';
    config.STRIPE_CANCEL_URL = 'http://localhost:3000/store?purchase=cancelled';
    // The state 20261205160010 leaves (cash bundles off, coin bundles on), and every seeded bundle's items on sale.
    for (const slug of ['s3_starter_kit', 's3_season_set']) await setActive(slug, false);
    for (const slug of [KIT, SET, MOVES, TERRACE, GOLD, 'zm_tifo_inferno', 'profile_frame_england', 'zm_cel_samba', 'zm_ball_goldfinal10', 'zm_cel_siu', 'zm_cel_sky', 'profile_frame_kickabout', ...BALLS]) await setActive(slug, true);
    // An older schema copy may lack this item (store content wave 12-01): the same row, only for this file.
    const [rabona] = await db.sql`SELECT 1 FROM store_products WHERE slug = 'card_anim_rabona_lift'`;
    if (!rabona) await addProduct('card_anim_rabona_lift', 'cosmetic', 3000, { game: 'profile', slot: 'card_animation', itemId: 'rabona-lift', rarity: 'rare', acquire: 'buy' });
    else await setActive('card_anim_rabona_lift', true);
  });
  beforeEach(() => {
    config.SEASON3_ITEMS_ENABLED = true;
    config.REAL_MONEY_ENABLED = true;
    stripe = fakeStripe();
    setRealMoneyStripeClientForTests(stripe.client as never);
  });
  afterAll(async () => {
    config.SEASON3_ITEMS_ENABLED = false;
    config.REAL_MONEY_ENABLED = false;
    if (users.length > 0) {
      await db.sql`DELETE FROM store_webhook_events WHERE object_id IN (SELECT stripe_checkout_id FROM store_purchases WHERE user_id = ANY(${users}::uuid[]))`;
      await db.sql`DELETE FROM store_transaction_logs WHERE user_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    for (const r of restoreActive) await db.sql`UPDATE store_products SET is_active = ${r.active} WHERE slug = ${r.slug}`;
    if (added.length > 0) await db.sql`DELETE FROM store_products WHERE slug = ANY(${added}::text[])`;
    await db.sql?.end();
  });

  const user = async (coins = 0, debtMinor = 0) => {
    const id = randomUUID();
    await db.sql`INSERT INTO users (id, nickname, coins, coin_debt_minor, email) VALUES (${id}, ${`cb-${id.slice(0, 8)}`}, ${coins}, ${debtMinor}, ${`cb-${id.slice(0, 8)}@example.test`})`;
    users.push(id);
    return id;
  };
  const coinsOf = async (id: string) => (await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${id}`)[0].coins;
  const debtOf = async (id: string) => Number((await db.sql<Array<{ d: string }>>`SELECT coin_debt_minor AS d FROM users WHERE id = ${id}`)[0].d);
  const qty = async (id: string, slug: string) =>
    (await db.sql<Array<{ quantity: number }>>`SELECT ui.quantity FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id WHERE ui.user_id = ${id} AND p.slug = ${slug}`)[0]?.quantity ?? 0;
  const own = (id: string, slug: string) => db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) SELECT ${id}, id, 1 FROM store_products WHERE slug = ${slug}`;
  const purchases = async (id: string) =>
    db.sql<Array<{ id: string; status: string; amount_cents: number; currency: string; request_id: string | null; slug: string }>>`
      SELECT sp.id, sp.status, sp.amount_cents, sp.currency, sp.request_id, p.slug FROM store_purchases sp JOIN store_products p ON p.id = sp.product_id
      WHERE sp.user_id = ${id} ORDER BY sp.created_at`;
  const claim = async (id: string, key: string) =>
    (await db.sql<Array<{ status: string; purchase_id: string }>>`SELECT status, purchase_id FROM store_chest_claims WHERE user_id = ${id} AND chest_id = ${key}`)[0] ?? null;
  const bundle = async (id: string, slug: string) => {
    const found = (await bundlesService.listBundles(id)).bundles.find((b) => b.slug === slug);
    if (!found) throw new Error(`no bundle ${slug}`);
    return found;
  };
  const buy = (id: string, slug: string, opts: { requestId?: string; maxPrice?: number; choice?: string | null } = {}) =>
    bundlesService.purchase(id, slug, { requestId: opts.requestId ?? randomUUID(), maxPrice: opts.maxPrice ?? 1_000_000, choice: opts.choice ?? null });
  const successLogs = async (id: string) =>
    db.sql<Array<{ coins_delta_minor: string; reason: string }>>`
      SELECT coins_delta_minor, reason FROM store_transaction_logs WHERE user_id = ${id} AND event_type = 'fulfillment_succeeded' ORDER BY created_at`;
  const cashCheckout = async (id: string, slug: 's3_starter_kit' | 's3_season_set') => {
    const choice = slug === 's3_starter_kit' ? BALLS[0] : undefined;
    const offer = (await realMoneyService.listOffers(id, US)).offers.find((o) => o.slug === slug)!;
    const hash = choice ? offer.choices!.find((c) => c.slug === choice)!.quoteHash : offer.quoteHash;
    const result = await realMoneyService.createCheckout({ id, email: null, is_guest: false } as never, slug, hash, { ...US, choice });
    return result.url.split('/').pop()!;
  };
  const fulfil = async (session: Stripe.Checkout.Session) =>
    storeService.fulfillCheckout(session.id, session.payment_intent as string, {
      id: `evt_${randomUUID()}`, type: 'checkout.session.completed', session, received: await realMoneyService.paymentReceived(session),
    });

  describe('seeded catalogue (default prices, plan §6.1)', () => {
    it('lists the five bundles at their list prices; with nothing owned the price is the list price', async () => {
      const me = await user();
      const { bundles } = await bundlesService.listBundles(me);
      const seeded = bundles.filter((b) => b.slug.startsWith('s3_bundle_'));
      expect(seeded.map((b) => [b.slug, b.listPrice, b.quote.fullValue, b.quote.price, b.limit])).toEqual([
        [KIT, 2000, 3600, 2000, 'account'],
        [SET, 9000, 13000, 9000, 'season'],
        [MOVES, 4500, 6000, 4500, null],
        [TERRACE, 4500, 6000, 4500, null],
        [GOLD, 12000, 16000, 12000, null],
      ]);
      const kit = seeded[0];
      expect(kit.choices!.map((c) => [c.choice, c.price])).toEqual(BALLS.map((slug) => [slug, 2000]));
      expect(kit.lines.map((l) => [l.slug, l.line])).toEqual([['profile_frame_kickabout', 'fixed'], ...BALLS.map((slug) => [slug, 'option'])]);
      // Matchday Moves mixes games: a Quiz Match celebration and a profile card animation.
      expect(seeded[2].lines.map((l) => l.game)).toEqual(['zone_match', 'profile']);
      expect(seeded.every((b) => !b.claimed && !b.checkoutOpen && b.lines.every((l) => !l.owned))).toBe(true);
    });

    it('a limited coin bundle claims the same key as its cash bundle', async () => {
      const rows = await db.sql<Array<{ slug: string; type: string; metadata: Record<string, unknown> }>>`
        SELECT slug, type, metadata FROM store_products WHERE slug IN ('s3_starter_kit', 's3_season_set', ${KIT}, ${SET})`;
      const by = new Map(rows.map((r) => [r.slug, r]));
      expect(bundleClaimKey(by.get(KIT)!.metadata as never)).toBe(claimKeyOf(by.get('s3_starter_kit') as never));
      expect(bundleClaimKey(by.get(SET)!.metadata as never)).toBe(claimKeyOf(by.get('s3_season_set') as never));
      expect(bundleClaimKey(by.get(SET)!.metadata as never)).toBe('season_set_s3');
    });

    it('the charge formula: floor(list × missing / full), the same number listed and debited', () => {
      expect(bundleCharge(2000, 3000, 3600)).toBe(1666);
      expect(bundleCharge(2000, 600, 3600)).toBe(333);
      expect(bundleCharge(12000, 8000, 16000)).toBe(6000);
      expect(bundleCharge(9000, 5000, 13000)).toBe(3461);
      expect(bundleCharge(4500, 0, 6000)).toBe(0);
    });
  });

  describe('buying', () => {
    it('nothing owned: pays the list price, gets every line, one completed coin purchase and a log of the real movement', async () => {
      const me = await user(20_000);
      const { wallet, receipt } = await buy(me, GOLD, { maxPrice: 12000 });
      expect(receipt).toMatchObject({ productSlug: GOLD, productType: 'coin_bundle', coinsSpent: 12000, granted: { zm_ball_goldfinal10: 1, zm_cel_siu: 1 }, replayed: false, choice: null });
      expect(wallet.coins).toBe(8000);
      expect(await coinsOf(me)).toBe(8000);
      expect(await qty(me, 'zm_ball_goldfinal10')).toBe(1);
      expect(await qty(me, 'zm_cel_siu')).toBe(1);
      expect(await purchases(me)).toMatchObject([{ status: 'completed', amount_cents: 12000, currency: 'coins', request_id: receipt.requestId, slug: GOLD }]);
      expect(await successLogs(me)).toMatchObject([{ coins_delta_minor: '-1200000', reason: 'coin_bundle_purchase' }]);
    });

    it('partly owned: pays only for what is missing and gets only that; never coins back', async () => {
      const me = await user(20_000);
      await own(me, 'zm_ball_goldfinal10');
      expect((await bundle(me, GOLD)).quote).toMatchObject({ fullValue: 16000, missingValue: 8000, price: 6000 });
      const { receipt } = await buy(me, GOLD, { maxPrice: 6000 });
      expect(receipt).toMatchObject({ coinsSpent: 6000, granted: { zm_cel_siu: 1 } });
      expect(await coinsOf(me)).toBe(14000);
      expect(await qty(me, 'zm_ball_goldfinal10')).toBe(1);

      const kitBuyer = await user(5000);
      await own(kitBuyer, 'profile_frame_kickabout');
      const kit = await bundle(kitBuyer, KIT);
      expect(kit.choices!.map((c) => c.price)).toEqual([1666, 1666, 1666]);
      expect(kit.lines.find((l) => l.slug === 'profile_frame_kickabout')!.owned).toBe(true);
      const bought = await buy(kitBuyer, KIT, { choice: BALLS[1], maxPrice: 1666 });
      expect(bought.receipt).toMatchObject({ coinsSpent: 1666, choice: BALLS[1], granted: { [BALLS[1]]: 1 } });
      expect(await coinsOf(kitBuyer)).toBe(5000 - 1666);
    });

    it('the card quote is the option the buyer owns least of', async () => {
      const me = await user();
      await own(me, BALLS[0]);
      const kit = await bundle(me, KIT);
      expect(kit.choices!.map((c) => c.price)).toEqual([333, 2000, 2000]);
      expect(kit.quote).toMatchObject({ choice: BALLS[1], price: 2000 });
      expect(kit.lines.find((l) => l.slug === BALLS[0])!.owned).toBe(true);
    });

    it('all owned: listed without a price and refused (already_owned) with nothing written', async () => {
      const me = await user(20_000);
      await own(me, 'zm_tifo_inferno');
      await own(me, 'profile_frame_england');
      expect((await bundle(me, TERRACE)).quote).toMatchObject({ missingValue: 0, price: null });
      await expect(buy(me, TERRACE)).rejects.toMatchObject({ statusCode: 409, code: 'already_owned' });
      expect(await coinsOf(me)).toBe(20_000);
      expect(await purchases(me)).toEqual([]);
    });

    it('a repeat purchase (a new confirmation) is refused: everything is owned now, or the once-only claim is used', async () => {
      const me = await user(30_000);
      await buy(me, MOVES);
      await expect(buy(me, MOVES)).rejects.toMatchObject({ code: 'already_owned' });
      await buy(me, KIT, { choice: BALLS[0] });
      // Another ball is still not owned, but the Starter Kit is once per account.
      await expect(buy(me, KIT, { choice: BALLS[2] })).rejects.toMatchObject({ statusCode: 409, code: 'already_claimed' });
      expect((await bundle(me, KIT)).claimed).toBe(true);
      expect(await coinsOf(me)).toBe(30_000 - 4500 - 2000);
      expect(await claim(me, 'starter_kit')).toMatchObject({ status: 'granted' });
    });

    it('the pick: required, one of the options, and only for a bundle that has one (400, nothing written)', async () => {
      const me = await user(30_000);
      await expect(buy(me, KIT)).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
      await expect(buy(me, KIT, { choice: 'zm_ball_goldfinal10' })).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
      await expect(buy(me, GOLD, { choice: BALLS[0] })).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
      expect(await purchases(me)).toEqual([]);
      expect(await claim(me, 'starter_kit')).toBeNull();
      expect(await coinsOf(me)).toBe(30_000);
    });

    it('the Season Set grants the Season 3 Ball (sold only inside it); the ball alone is never sold for coins', async () => {
      const me = await user(20_000);
      const { receipt } = await buy(me, SET, { maxPrice: 9000 });
      expect(receipt.granted).toEqual({ zm_ball_season3: 1, zm_cel_sky: 1 });
      expect(await claim(me, 'season_set_s3')).toMatchObject({ status: 'granted', purchase_id: receipt.purchaseId });
      const other = await user(20_000);
      await expect(storeService.purchaseWithCoins(other, 'zm_ball_season3', { requestId: randomUUID() })).rejects.toMatchObject({ statusCode: 404 });
      expect(await qty(other, 'zm_ball_season3')).toBe(0);
    });

    it('price changed: refused above maxPrice with the new price, no charge; the same request id then buys', async () => {
      const me = await user(20_000);
      const requestId = randomUUID();
      await expect(buy(me, GOLD, { requestId, maxPrice: 11999 })).rejects.toMatchObject({ statusCode: 409, code: 'price_changed', details: { price: 12000 } });
      expect(await coinsOf(me)).toBe(20_000);
      const { receipt } = await buy(me, GOLD, { requestId, maxPrice: 12000 });
      expect(receipt).toMatchObject({ requestId, coinsSpent: 12000, replayed: false });
    });

    it('a list price raised after the quote is refused, never charged (price is data: one UPDATE)', async () => {
      const me = await user(20_000);
      const shown = (await bundle(me, MOVES)).quote.price!;
      await db.sql`UPDATE store_products SET price_cents = 5000 WHERE slug = ${MOVES}`;
      try {
        await expect(buy(me, MOVES, { maxPrice: shown })).rejects.toMatchObject({ code: 'price_changed', details: { price: 5000 } });
        expect((await bundle(me, MOVES)).quote.price).toBe(5000);
      } finally {
        await db.sql`UPDATE store_products SET price_cents = 4500 WHERE slug = ${MOVES}`;
      }
      expect(await coinsOf(me)).toBe(20_000);
    });

    it('not enough coins: a clean 400 before any write; the same request id buys once there are coins', async () => {
      const me = await user(11_999);
      const requestId = randomUUID();
      await expect(buy(me, GOLD, { requestId })).rejects.toMatchObject({ statusCode: 400, code: 'not_enough_coins' });
      expect(await purchases(me)).toEqual([]);
      expect(await qty(me, 'zm_cel_siu')).toBe(0);
      expect(await successLogs(me)).toEqual([]);
      await db.sql`UPDATE users SET coins = 12000 WHERE id = ${me}`;
      expect((await buy(me, GOLD, { requestId })).receipt.coinsSpent).toBe(12000);
      expect(await coinsOf(me)).toBe(0);
    });

    it('coin debt: the debit and its log are the real wallet movement; the debt is untouched', async () => {
      const me = await user(13_000, 50_000);
      const { wallet } = await buy(me, GOLD);
      expect(await coinsOf(me)).toBe(1000);
      expect(await debtOf(me)).toBe(50_000);
      expect(wallet).toMatchObject({ coins: 1000, coinDebt: 500 });
      expect(await successLogs(me)).toMatchObject([{ coins_delta_minor: '-1200000' }]);
    });
  });

  describe('one charge per confirmation', () => {
    it('replay: the same request id returns the first receipt, also after the price or the catalogue changed', async () => {
      const me = await user(20_000);
      const requestId = randomUUID();
      const first = await buy(me, KIT, { requestId, choice: BALLS[2] });
      // A lost reply: the client sends the same request again.
      const again = await buy(me, KIT, { requestId, choice: BALLS[2], maxPrice: 1 });
      expect(again.receipt).toEqual({ ...first.receipt, replayed: true });
      expect(again.wallet.coins).toBe(18_000);
      await setActive(KIT, false);
      try {
        expect((await buy(me, KIT, { requestId, choice: BALLS[2] })).receipt.replayed).toBe(true);
      } finally {
        await setActive(KIT, true);
      }
      expect(await purchases(me)).toHaveLength(1);
      expect(await coinsOf(me)).toBe(18_000);
    });

    it('replay is decided before every check: balance, ownership, claim, pick, price, catalogue, an open checkout', async () => {
      // Exactly the price: after the debit the wallet is 0.
      const me = await user(2000);
      const requestId = randomUUID();
      const send = () => buy(me, KIT, { requestId, choice: BALLS[1], maxPrice: 2000 });
      const first = (await send()).receipt;
      const replays = async (state: string) => {
        const again = await send().catch((error: unknown) => {
          throw new Error(`${state}: ${String((error as Error).message)}`);
        });
        expect(again.receipt, state).toEqual({ ...first, replayed: true });
      };
      await replays('no coins left');
      expect(await coinsOf(me)).toBe(0);
      await replays('once-only claim used');
      await own(me, BALLS[0]);
      await own(me, BALLS[2]);
      expect((await bundle(me, KIT)).quote.price).toBeNull();
      await replays('every line owned');
      const touched = [BALLS[1], KIT];
      try {
        await setActive(BALLS[1], false);
        await replays('the picked option off sale');
        await db.sql`UPDATE store_products SET price_cents = 2500 WHERE slug = ${KIT}`;
        await replays('list price raised above maxPrice');
        await setActive(KIT, false);
        await replays('bundle off sale');
        await db.sql`UPDATE store_chest_claims SET status = 'reserved' WHERE user_id = ${me} AND chest_id = 'starter_kit'`;
        await replays('a cash checkout holds the claim');
      } finally {
        await db.sql`UPDATE store_products SET price_cents = 2000 WHERE slug = ${KIT}`;
        for (const slug of touched) await setActive(slug, true);
      }
      expect(await purchases(me)).toHaveLength(1);
      expect(await coinsOf(me)).toBe(0);
    });

    it('a request id replays only for its own account: another account sending it is a purchase of its own, never the receipt', async () => {
      const a = await user(20_000);
      const b = await user(10_000);
      const poor = await user(100);
      const requestId = randomUUID();
      const first = (await buy(a, GOLD, { requestId })).receipt;
      // The same bundle and request id from an account that can't pay: refused on its own terms, nothing of a's.
      await expect(buy(poor, GOLD, { requestId })).rejects.toMatchObject({ code: 'not_enough_coins' });
      expect(await purchases(poor)).toEqual([]);
      const theirs = (await buy(b, MOVES, { requestId })).receipt;
      expect(theirs).toMatchObject({ replayed: false, productSlug: MOVES, coinsSpent: 4500 });
      expect(theirs.purchaseId).not.toBe(first.purchaseId);
      expect(await coinsOf(a)).toBe(8000);
      expect(await coinsOf(b)).toBe(5500);
      expect((await buy(a, GOLD, { requestId })).receipt).toEqual({ ...first, replayed: true });
    });

    it('a request id is one purchase: another bundle, another pick or a game item with it is refused', async () => {
      const me = await user(30_000);
      const requestId = randomUUID();
      await buy(me, KIT, { requestId, choice: BALLS[0] });
      await expect(buy(me, KIT, { requestId, choice: BALLS[1] })).rejects.toMatchObject({ code: 'request_id_reused' });
      await expect(buy(me, GOLD, { requestId })).rejects.toMatchObject({ code: 'request_id_reused' });
      await expect(storeService.purchaseWithCoins(me, 'zm_cel_samba', { requestId })).rejects.toMatchObject({ code: 'request_id_reused' });
      const itemRequest = randomUUID();
      await storeService.purchaseWithCoins(me, 'zm_cel_samba', { requestId: itemRequest });
      await expect(buy(me, MOVES, { requestId: itemRequest })).rejects.toMatchObject({ code: 'request_id_reused' });
      expect(await coinsOf(me)).toBe(30_000 - 2000 - 3000);
    });

    it('a lost reply, then a new confirmation (another request id): refused, never a second charge', async () => {
      const me = await user(20_000);
      await buy(me, GOLD);
      await expect(buy(me, GOLD)).rejects.toMatchObject({ code: 'already_owned' });
      expect(await coinsOf(me)).toBe(8000);
    });

    it('two tabs buy the same bundle at once (two request ids): one charge, the other refused', async () => {
      const me = await user(30_000);
      const results = await Promise.allSettled([buy(me, GOLD), buy(me, GOLD), buy(me, GOLD)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      for (const r of results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')) expect(r.reason).toMatchObject({ code: 'already_owned' });
      expect(await coinsOf(me)).toBe(18_000);
      expect(await purchases(me)).toHaveLength(1);
    });

    it('the same request sent twice at once: one charge, the other replays it', async () => {
      const me = await user(30_000);
      const requestId = randomUUID();
      const [a, b] = await Promise.all([buy(me, SET, { requestId }), buy(me, SET, { requestId })]);
      expect([a.receipt.replayed, b.receipt.replayed].sort()).toEqual([false, true]);
      expect(a.receipt.purchaseId).toBe(b.receipt.purchaseId);
      expect(await coinsOf(me)).toBe(21_000);
    });

    it('two once-only buys with different picks at once: one claim, one charge', async () => {
      const me = await user(30_000);
      const results = await Promise.allSettled([buy(me, KIT, { choice: BALLS[0] }), buy(me, KIT, { choice: BALLS[1] })]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!.reason).toMatchObject({ code: 'already_claimed' });
      expect(await coinsOf(me)).toBe(28_000);
    });
  });

  describe('cash and coin share the once-only claims', () => {
    it('a cash Starter Kit already had (paid, or refunded since) refuses the coin one', async () => {
      const me = await user(30_000);
      await setActive('s3_starter_kit', true);
      let sessionId: string;
      try {
        sessionId = await cashCheckout(me, 's3_starter_kit');
      } finally {
        await setActive('s3_starter_kit', false);
      }
      await fulfil(stripe.paid(sessionId));
      expect(await claim(me, 'starter_kit')).toMatchObject({ status: 'granted' });
      await expect(buy(me, KIT, { choice: BALLS[1] })).rejects.toMatchObject({ code: 'already_claimed' });
      expect((await bundle(me, KIT)).claimed).toBe(true);
      await db.sql`UPDATE store_purchases SET status = 'refunded' WHERE stripe_checkout_id = ${sessionId}`;
      await expect(buy(me, KIT, { choice: BALLS[1] })).rejects.toMatchObject({ code: 'already_claimed' });
      // The cash kit's own 5,000 coins; the coin buys charged nothing.
      expect(await coinsOf(me)).toBe(35_000);
    });

    it('a coin Starter Kit refuses a cash checkout of it (if cash were ever on sale again)', async () => {
      const me = await user(30_000);
      await buy(me, KIT, { choice: BALLS[0] });
      await setActive('s3_starter_kit', true);
      try {
        const offer = (await realMoneyService.listOffers(me, US)).offers.find((o) => o.slug === 's3_starter_kit')!;
        expect(offer.claimed).toBe(true);
        await expect(realMoneyService.createCheckout({ id: me, email: null, is_guest: false } as never, 's3_starter_kit', offer.choices![1].quoteHash, { ...US, choice: BALLS[1] }))
          .rejects.toMatchObject({ code: 'already_claimed' });
      } finally {
        await setActive('s3_starter_kit', false);
      }
    });

    it('an open cash checkout (made before the move to coins) holds the claim: the coin buy waits (checkout_open), then follows it', async () => {
      const me = await user(30_000);
      await setActive('s3_season_set', true);
      let sessionId: string;
      try {
        sessionId = await cashCheckout(me, 's3_season_set');
      } finally {
        await setActive('s3_season_set', false);
      }
      expect(await claim(me, 'season_set_s3')).toMatchObject({ status: 'reserved' });
      expect(await bundle(me, SET)).toMatchObject({ checkoutOpen: true, claimed: false });
      await expect(buy(me, SET)).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT', details: { reason: 'checkout_open' } });
      expect(await coinsOf(me)).toBe(30_000);
      // The session expires unpaid: the claim is free and coins can buy it.
      await realMoneyService.closeUnpaidCheckout({ id: `evt_${randomUUID()}`, type: 'checkout.session.expired' }, { id: sessionId, metadata: {} });
      expect((await buy(me, SET)).receipt.coinsSpent).toBe(9000);
    });

    it('a pending cash checkout racing a coin buy: whichever way it lands, one of them has the bundle, never both', async () => {
      const me = await user(30_000);
      await setActive('s3_season_set', true);
      let sessionId: string;
      try {
        sessionId = await cashCheckout(me, 's3_season_set');
      } finally {
        await setActive('s3_season_set', false);
      }
      const session = stripe.paid(sessionId);
      const [coin] = await Promise.allSettled([buy(me, SET), fulfil(session)]);
      // The reservation belongs to the cash checkout: the coin buy is refused (checkout_open before, already_claimed after).
      expect(coin.status).toBe('rejected');
      expect((coin as PromiseRejectedResult).reason.code).toMatch(/^(CONFLICT|already_claimed)$/);
      expect(await claim(me, 'season_set_s3')).toMatchObject({ status: 'granted' });
      expect(await coinsOf(me)).toBe(30_000 + 3000);
      expect(await qty(me, 'zm_ball_season3')).toBe(1);
    });

    it('an old cash checkout paid after the cutover still fulfils from its saved quote, and the coin bundle is then had', async () => {
      const me = await user(10_000);
      await setActive('s3_starter_kit', true);
      let sessionId: string;
      try {
        sessionId = await cashCheckout(me, 's3_starter_kit');
      } finally {
        await setActive('s3_starter_kit', false);
      }
      // Cash sales are off now: the row is inactive, the open checkout is still paid.
      await fulfil(stripe.paid(sessionId));
      const [row] = await db.sql<Array<{ status: string; grant_result: { coins: number; items: Array<{ slug: string }> } }>>`
        SELECT status, grant_result FROM store_purchases WHERE stripe_checkout_id = ${sessionId}`;
      expect(row.status).toBe('completed');
      expect(row.grant_result.coins).toBe(5000);
      expect(row.grant_result.items.map((i) => i.slug).sort()).toEqual(['profile_frame_kickabout', BALLS[0]]);
      expect(await coinsOf(me)).toBe(15_000);
      await expect(buy(me, KIT, { choice: BALLS[1] })).rejects.toMatchObject({ code: 'already_claimed' });
    });

    it('cash bundles are off sale after the move: not offered, no checkout', async () => {
      const me = await user();
      const slugs = (await realMoneyService.listOffers(me, US)).offers.map((o) => o.slug);
      expect(slugs).not.toContain('s3_starter_kit');
      expect(slugs).not.toContain('s3_season_set');
      await expect(realMoneyService.createCheckout({ id: me, email: null, is_guest: false } as never, 's3_season_set', 'f'.repeat(64), US)).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  describe('lines that are not on sale', () => {
    const tag = randomUUID().slice(0, 6);
    const item = (name: string) => `zz_cb_${tag}_${name}`;
    beforeAll(async () => {
      await addProduct(item('ball'), 'cosmetic', 1000, { game: 'zone_match', slot: 'ball', itemId: item('ball'), rarity: 'common', acquire: 'buy' });
      await addProduct(item('off'), 'cosmetic', 1000, { game: 'zone_match', slot: 'ball', itemId: item('off'), rarity: 'common', acquire: 'buy' }, false);
      await addProduct(item('earned'), 'cosmetic', 1000, { game: 'zone_match', slot: 'ball', itemId: item('earned'), rarity: 'common', acquire: 'earn' }, false);
      await addProduct(item('b_off'), 'coin_bundle', 1500, { season: 3, bundleId: `zz${tag}_off`, contents: [item('ball'), item('off')] });
      await addProduct(item('b_earn'), 'coin_bundle', 1500, { season: 3, bundleId: `zz${tag}_earn`, contents: [item('ball'), item('earned')] });
      await addProduct(item('b_via'), 'coin_bundle', 1500, { season: 3, bundleId: `zz${tag}_via`, contents: [item('ball'), 'zm_ball_season3'] });
      await addProduct(item('b_pick'), 'coin_bundle', 1500, { season: 3, bundleId: `zz${tag}_pick`, contents: [item('ball')], choice: { options: [item('off'), 'zm_cel_samba'] } });
    });

    it('an off-sale, earned or other-bundle-only line: not listed, and refused without a charge', async () => {
      const me = await user(10_000);
      const listed = (await bundlesService.listBundles(me)).bundles.map((b) => b.slug);
      expect(listed).not.toContain(item('b_off'));
      expect(listed).not.toContain(item('b_earn'));
      expect(listed).not.toContain(item('b_via'));
      await expect(buy(me, item('b_off'))).rejects.toMatchObject({ code: 'item_unavailable' });
      await expect(buy(me, item('b_earn'))).rejects.toMatchObject({ code: 'earn_only' });
      // The Season 3 Ball's buyVia is 'season_set': no other bundle can sell it.
      await expect(buy(me, item('b_via'))).rejects.toMatchObject({ code: 'item_unavailable' });
      expect(await coinsOf(me)).toBe(10_000);
    });

    it('an option off sale is left out of the pick; the others are on offer', async () => {
      const me = await user(10_000);
      const pick = await bundle(me, item('b_pick'));
      expect(pick.lines.map((l) => l.slug)).toEqual([item('ball'), 'zm_cel_samba']);
      expect(pick.choices!.map((c) => [c.choice, c.price])).toEqual([['zm_cel_samba', 1500]]);
      await expect(buy(me, item('b_pick'), { choice: item('off') })).rejects.toMatchObject({ code: 'item_unavailable' });
      expect((await buy(me, item('b_pick'), { choice: 'zm_cel_samba', maxPrice: 1500 })).receipt.coinsSpent).toBe(1500);
    });
  });

  describe('flag off (SEASON3_ITEMS_ENABLED=false)', () => {
    it('the bundle service is off, and the legacy store reads and sells exactly as without the coin bundles', async () => {
      const me = await user(30_000);
      const withBundles = await storeService.listProducts();
      config.SEASON3_ITEMS_ENABLED = false;
      await expect(bundlesService.listBundles(me)).rejects.toMatchObject({ statusCode: 404, code: 'feature_disabled' });
      await expect(buy(me, GOLD)).rejects.toMatchObject({ statusCode: 404, code: 'feature_disabled' });
      const off = await storeService.listProducts();
      expect(off.items.some((p) => p.type === 'coin_bundle')).toBe(false);
      // The same payload as with the coin bundle rows gone.
      await db.sql`UPDATE store_products SET is_active = false WHERE type = 'coin_bundle'`;
      try {
        expect(await storeService.listProducts()).toEqual(off);
      } finally {
        await db.sql`UPDATE store_products SET is_active = true WHERE slug IN (${KIT}, ${SET}, ${MOVES}, ${TERRACE}, ${GOLD})`;
      }
      // A bundle slug is unknown to the legacy purchase and checkout paths (as an unknown slug is).
      const unknown = await storeService.purchaseWithCoins(me, 'zz_no_such_product').catch((e: unknown) => e);
      const bundleSlug = await storeService.purchaseWithCoins(me, GOLD).catch((e: unknown) => e);
      expect(bundleSlug).toMatchObject({ statusCode: 404, message: (unknown as Error).message });
      await expect(storeService.createCheckoutSession(me, GOLD)).rejects.toMatchObject({ statusCode: 404 });
      expect(await coinsOf(me)).toBe(30_000);
      config.SEASON3_ITEMS_ENABLED = true;
      expect(withBundles.items.some((p) => p.type === 'coin_bundle')).toBe(false);
    });
  });
});
