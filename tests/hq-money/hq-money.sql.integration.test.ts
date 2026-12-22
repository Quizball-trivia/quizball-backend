import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Real Postgres (`npm run test:hq-sql`, or HQ_SQL_TEST_DB_URL=<superuser url>): creates and drops its own database,
// with only the columns the money page reads.
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({
  get sql() { return db.sql; },
  withStatementTimeout: (fn: (tx: unknown) => Promise<unknown>) => db.sql.begin((tx) => fn(tx)),
}));
const { hqMoneyRepo } = await import('../../src/modules/hq-money/hq-money.repo.js');
const { buildSales } = await import('../../src/modules/hq-money/hq-money.service.js');

const ADMIN_URL = process.env.HQ_SQL_TEST_DB_URL;
const DB_NAME = 'hq_money_sql_test';
const LIVE = { live: true };
const RANGE = { beforeFrom: '2026-12-08', from: '2026-12-15', today: '2026-12-21' };

const TABLES = `
CREATE TABLE users (id uuid PRIMARY KEY, nickname text, email text, country text, is_ai boolean NOT NULL DEFAULT false);
CREATE TABLE store_products (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), slug text UNIQUE NOT NULL, type text NOT NULL, name jsonb NOT NULL DEFAULT '{}');
CREATE TABLE store_purchases (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id), product_id uuid NOT NULL REFERENCES store_products(id),
  stripe_checkout_id text UNIQUE, stripe_payment_intent text, status text NOT NULL, amount_cents integer NOT NULL, currency text NOT NULL,
  fulfilled_at timestamptz, created_at timestamptz NOT NULL, grant_quote jsonb, grant_result jsonb, clawback jsonb, tier_check jsonb);
CREATE TABLE store_transaction_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), purchase_id uuid, reason text);
CREATE TABLE native_store_intents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), purchase_id uuid UNIQUE REFERENCES store_purchases(id), platform text NOT NULL, sandbox boolean NOT NULL);
`;
const ANA = '00000000-0000-4000-8000-000000000001';
const LEO = '00000000-0000-4000-8000-000000000002';
const BOT = '00000000-0000-4000-8000-000000000003';

describe.skipIf(!ADMIN_URL)('HQ money on real Postgres', () => {
  let admin: ReturnType<typeof postgres>;
  let n = 0;
  type Json = Record<string, unknown>;
  const buy = async (o: {
    who?: string; slug?: string; cents?: number; status?: string; at: string; paidAt?: string | null; session?: string | null; currency?: string;
    quote?: Json; result?: Json; clawback?: Json; tier?: Json; native?: { platform: string; sandbox: boolean };
  }) => {
    const j = (v?: Json) => (v ? JSON.stringify(v) : null);
    const status = o.status ?? 'completed';
    const paidAt = o.paidAt === undefined ? (status === 'completed' || status === 'refunded' ? o.at : null) : o.paidAt;
    const session = o.native || o.session === null ? null : `${o.session ?? 'cs_live_'}${++n}`;
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO store_purchases (user_id, product_id, stripe_checkout_id, stripe_payment_intent, status, amount_cents, currency, fulfilled_at, created_at,
        grant_quote, grant_result, clawback, tier_check)
      SELECT ${o.who ?? ANA}::uuid, id, ${session}, ${session && (status === 'completed' || status === 'refunded') ? `pi_${n}` : null}, ${status}, ${o.cents ?? 999}, ${o.currency ?? 'usd'},
        ${paidAt}::timestamptz, ${o.at}::timestamptz, ${j(o.quote)}::text::jsonb, ${j(o.result)}::text::jsonb, ${j(o.clawback)}::text::jsonb, ${j(o.tier)}::text::jsonb
        FROM store_products WHERE slug = ${o.slug ?? 'coins'} RETURNING id`;
    if (o.native) await db.sql`INSERT INTO native_store_intents (purchase_id, platform, sandbox) VALUES (${row!.id}, ${o.native.platform}, ${o.native.sandbox})`;
    return row!.id;
  };

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME}`);
    await admin.unsafe(`CREATE DATABASE ${DB_NAME}`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DB_NAME}`;
    db.sql = postgres(url.toString(), { max: 4, onnotice: () => {} });
    await db.sql.unsafe(TABLES);
    await db.sql`INSERT INTO users (id, nickname, email, country, is_ai) VALUES
      (${ANA}, 'ana', 'ana@example.test', 'ge', false), (${LEO}, 'leo', 'leo@example.test', 'US', false), (${BOT}, 'bot', null, 'BR', true)`;
    await db.sql`INSERT INTO store_products (slug, type, name) VALUES
      ('coins', 'coin_pack', '{"en":"22,000 Coins"}'), ('kit', 'chest', '{"en":"Starter Kit"}'), ('ball', 'cosmetic', '{"en":"Test Ball"}'), ('frame', 'cosmetic', '{}')`;

    // Today in Georgia (21 Dec): 00:30 on the 21st is still the 20th in UTC.
    await buy({ who: ANA, slug: 'kit', cents: 149, at: '2026-12-20T20:30:00Z', quote: { tier: 'reduced' }, tier: { outcome: 'captured', cardCountry: 'GE' },
      result: { totalCoins: 10000, items: [{ slug: 'ball' }, { slug: 'frame' }, { slug: 'gone' }] } });
    // Opened just before midnight, paid after it: a sale of the day it was paid.
    await buy({ who: LEO, cents: 1000, at: '2026-12-20T19:59:00Z', paidAt: '2026-12-20T20:01:00Z' });
    // 18 Dec: half refunded, charged in another currency (500 of 1000 is half of the price).
    await buy({ who: LEO, cents: 1000, at: '2026-12-18T10:00:00Z', clawback: { receivedCents: 2700, refundedCents: 1350, disputedCents: 0 } });
    // 17 Dec: refunded in full; 16 Dec: disputed in full (still 'completed' while open).
    await buy({ who: ANA, cents: 1999, status: 'refunded', at: '2026-12-17T10:00:00Z', clawback: { receivedCents: 1999, refundedCents: 1999, disputedCents: 0 } });
    await buy({ who: LEO, cents: 499, at: '2026-12-16T10:00:00Z', clawback: { receivedCents: 499, refundedCents: 0, disputedCents: 499, provisional: true } });
    // Paid twice for a once-only bundle, not refunded yet.
    await buy({ who: ANA, slug: 'kit', cents: 299, at: '2026-12-15T10:00:00Z', result: { duplicateOf: ANA, items: [] } });
    // The seven days before.
    await buy({ who: ANA, cents: 700, at: '2026-12-10T10:00:00Z' });
    // Never money: a card from the wrong price country, an abandoned checkout, an open one.
    await buy({ who: LEO, slug: 'kit', cents: 149, status: 'failed', at: '2026-12-21T09:00:00Z', quote: { tier: 'reduced' }, tier: { outcome: 'voided', reason: 'tier_mismatch', cardCountry: 'US' } });
    await buy({ who: LEO, status: 'failed', at: '2026-12-21T09:01:00Z' });
    await buy({ who: LEO, status: 'pending', at: '2026-12-21T09:02:00Z' });
    // Left out on production: test mode, a checkout that never reached Stripe, a sandbox app purchase.
    await buy({ session: 'cs_test_', cents: 5000, at: '2026-12-21T09:00:00Z' });
    await buy({ session: null, status: 'pending', cents: 5000, at: '2026-12-21T09:00:00Z' });
    await buy({ native: { platform: 'ios', sandbox: true }, cents: 5000, at: '2026-12-21T09:00:00Z' });
    // A real App Store purchase counts.
    await buy({ who: ANA, native: { platform: 'ios', sandbox: false }, cents: 200, at: '2026-12-19T09:00:00Z' });
    // Bought with coins: the player's, not the bot's.
    await buy({ who: ANA, slug: 'ball', cents: 3000, currency: 'coins', session: null, at: '2026-12-20T09:00:00Z' });
    await buy({ who: LEO, slug: 'ball', cents: 3000, currency: 'coins', session: null, at: '2026-12-20T09:00:00Z' });
    await buy({ who: BOT, slug: 'ball', cents: 3000, currency: 'coins', session: null, at: '2026-12-20T09:00:00Z' });
    await buy({ who: ANA, slug: 'frame', cents: 500, currency: 'coins', session: null, at: '2026-12-01T09:00:00Z' });
  });
  afterAll(async () => {
    await db.sql?.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME}`);
    await admin.end();
  });

  it('counts live money only, on the Georgia day it was paid, less what was given back', async () => {
    const s = await hqMoneyRepo.sales(LIVE, RANGE);
    expect(s.today).toEqual({ gross: 1149, returned: 0, sales: 2, buyers: 2 });
    expect(s.period).toEqual({ gross: 149 + 1000 + 1000 + 1999 + 499 + 299 + 200, returned: 500 + 1999 + 499, sales: 7, buyers: 2 });
    expect(s.before).toEqual({ gross: 700, returned: 0, sales: 1, buyers: 1 });
    expect(s.ever).toMatchObject({ gross: s.period.gross + 700, sales: 8, since: '2026-12-10' });
    expect(s.attention).toEqual({ disputed: 1, refund_owed: 1 });
    expect(s.days).toHaveLength(7);
    expect(s.days[0]).toEqual({ day: '2026-12-15', gross: 299, returned: 0, sales: 1 });
    expect(s.days[5]).toEqual({ day: '2026-12-20', gross: 0, returned: 0, sales: 0 });
    expect(s.days.reduce((sum, d) => sum + d.gross, 0)).toBe(s.period.gross);
  });

  it('breaks the period down by product, country and buyer, each adding up to the period', async () => {
    const s = await hqMoneyRepo.sales(LIVE, RANGE);
    expect(s.products.map((p) => [p.name, p.sales, p.gross])).toEqual([['22,000 Coins', 5, 4698], ['Starter Kit', 2, 448]]);
    expect(s.countries.map((c) => [c.country, c.gross, c.returned])).toEqual([['GE', 2647, 1999], ['US', 2499, 999]]);
    expect(s.buyers.map((b) => [b.nickname, b.gross - b.returned])).toEqual([['leo', 1500], ['ana', 648]]);
    // Opened in the period on the web: the App Store purchase has no checkout of ours.
    expect(s.checkouts).toEqual({ opened: 9, paid: 6, card_country: 1 });
  });

  it('lists what coins were spent on, without bots or older days', async () => {
    const s = await hqMoneyRepo.sales(LIVE, RANGE);
    expect(s.coinTotals).toEqual({ units: 2, buyers: 2, coins: 6000 });
    expect(s.coinItems).toEqual([{ slug: 'ball', name: 'Test Ball', type: 'cosmetic', units: 2, buyers: 2, coins: 6000 }]);
  });

  it('names every state, and what the buyer got', async () => {
    const all = await hqMoneyRepo.purchases(LIVE, 'all', 50, 0);
    expect(all.total).toBe(11);
    expect(all.rows.map((r) => r.state)).toEqual([
      'open', 'not_paid', 'card_country', 'paid', 'paid', 'paid', 'part_refunded', 'refunded', 'disputed', 'refund_owed', 'paid',
    ]);
    expect(all.rows[3]).toMatchObject({ nickname: 'ana', country: 'GE', name: 'Starter Kit', price: 149, tier: 'reduced', card_country: 'GE', coins: 10000, items: ['Test Ball', 'frame', 'gone'] });
    expect(all.rows[2]).toMatchObject({ card_country: 'US', paid_at: null });
    expect(all.rows.find((r) => r.platform === 'ios')).toMatchObject({ price: 200, payment_intent: null });
  });

  it('tells a refund still owed from one made, and an open dispute from a lost one', async () => {
    const day = '2025-06-10T10:00:00Z';
    const range = { beforeFrom: '2025-06-01', from: '2025-06-08', today: '2025-06-14' };
    const tier = { outcome: 'refunded', reason: 'tier_mismatch', cardCountry: 'US', paymentIntentId: 'pi_caught' };
    const before = (await hqMoneyRepo.sales(LIVE, range)).attention;
    const ids = {
      asked: await buy({ status: 'failed', at: day, tier }),
      made: await buy({ status: 'failed', at: day, tier }),
      lost: await buy({ at: day, clawback: { receivedCents: 999, refundedCents: 0, disputedCents: 999, provisional: false } }),
      partly: await buy({ at: day, cents: 299, result: { duplicateOf: ANA }, clawback: { receivedCents: 299, refundedCents: 100, disputedCents: 0 } }),
      // All but one unit of the local currency: rounds to the whole price, but is not all of it.
      almost: await buy({ at: day, cents: 299, result: { duplicateOf: ANA }, clawback: { receivedCents: 805, refundedCents: 804, disputedCents: 0 } }),
      now: await buy({ at: day, quote: { coins: 22000 } }),
      resized: await buy({ at: day, quote: { coins: 18000 } }),
    };
    await db.sql`INSERT INTO store_transaction_logs (purchase_id, reason) VALUES (${ids.made}, 'ineligible_capture_refunded')`;
    const { rows } = await hqMoneyRepo.purchases(LIVE, 'all', 50, 0);
    const by = (id: string) => rows.find((r) => r.id === id)!;
    expect(by(ids.asked)).toMatchObject({ state: 'refund_owed', payment_intent: 'pi_caught' });
    expect(by(ids.made).state).toBe('refund_sent');
    expect(by(ids.almost).state).toBe('refund_owed');
    expect(by(ids.lost).state).toBe('dispute_lost');
    expect(by(ids.partly)).toMatchObject({ state: 'refund_owed', returned: 100 });
    expect(by(ids.resized).name).toBe('18,000 Coins');
    const after = await hqMoneyRepo.sales(LIVE, range);
    expect(after.attention).toEqual({ disputed: before.disputed, refund_owed: before.refund_owed + 3 });
    expect(after.products.filter((p) => ['18,000 Coins', '22,000 Coins'].includes(p.name)).map((p) => p.name).sort()).toEqual(['18,000 Coins', '22,000 Coins']);
    await db.sql`DELETE FROM store_purchases WHERE id = ANY(${Object.values(ids)}::uuid[])`;
  });

  it('filters and pages', async () => {
    expect((await hqMoneyRepo.purchases(LIVE, 'bought', 50, 0)).total).toBe(8);
    expect((await hqMoneyRepo.purchases(LIVE, 'returned', 50, 0)).total).toBe(4);
    expect((await hqMoneyRepo.purchases(LIVE, 'unpaid', 50, 0)).total).toBe(3);
    const [first, second] = [await hqMoneyRepo.purchases(LIVE, 'all', 6, 0), await hqMoneyRepo.purchases(LIVE, 'all', 6, 6)];
    expect(new Set([...first.rows, ...second.rows].map((r) => r.id)).size).toBe(11);
  });

  it('off production counts the test payments instead', async () => {
    const s = await hqMoneyRepo.sales({ live: false }, RANGE);
    expect(s.period).toEqual({ gross: 10000, returned: 0, sales: 2, buyers: 1 });
  });

  it('is all zeros, not an error, when nothing was sold', async () => {
    const s = await hqMoneyRepo.sales(LIVE, { beforeFrom: '2025-01-01', from: '2025-01-08', today: '2025-01-14' });
    const page = buildSales({ ...s, ever: { ...s.today, since: null } }, { from: '2025-01-08', today: '2025-01-14', days: 7 }, new Date('2025-01-14T08:00:00Z'));
    expect(page.totals.period).toEqual({ grossCents: 0, returnedCents: 0, netCents: 0, sales: 0, buyers: 0 });
    expect(page).toMatchObject({ products: [], countries: [], buyers: [], coins: { units: 0, coins: 0, items: [] } });
    expect(page.series).toHaveLength(7);
  });
});
