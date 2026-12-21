import { sql, withStatementTimeout } from '../../db/index.js';

/**
 * Real-money sales for HQ → Money, from store_purchases. Only sales of this environment's kind count: production counts
 * live Stripe checkouts and real App Store / Google Play purchases, everything else counts test ones. (Production still
 * holds test-mode checkouts from before launch: they were never money.)
 *
 * Amounts are the price in USD cents. A refund or dispute is recorded in the currency the card was charged in, so what
 * was given back is that share of the price. A sale counts on the Georgia day it was paid, and so does its refund. The
 * app stores do not tell us what they charged: an App Store or Google Play sale counts at our own price.
 */

export type SaleState = 'paid' | 'part_refunded' | 'refunded' | 'disputed' | 'dispute_lost' | 'refund_owed' | 'refund_sent' | 'open' | 'not_paid' | 'card_country';
export type PurchaseFilter = 'all' | 'bought' | 'returned' | 'unpaid';
export type Platform = 'web' | 'ios' | 'android';

export interface MoneyMode {
  /** Live money (production) or test payments (everywhere else). */
  live: boolean;
}

export interface TotalsRow { gross: number; returned: number; sales: number; buyers: number }
export interface DayRow { day: string; gross: number; returned: number; sales: number }
export interface ProductRow { slug: string; name: string; type: string; sales: number; buyers: number; gross: number; returned: number }
export interface CountryRow { country: string | null; sales: number; buyers: number; gross: number; returned: number }
export interface BuyerRow { user_id: string; nickname: string | null; email: string | null; country: string | null; sales: number; gross: number; returned: number; last_at: Date }
export interface CheckoutsRow { opened: number; paid: number; card_country: number }
export interface CoinItemRow { slug: string; name: string; type: string; units: number; buyers: number; coins: number }
export interface CoinTotalsRow { units: number; buyers: number; coins: number }

export interface SalesRows {
  today: TotalsRow;
  period: TotalsRow;
  before: TotalsRow;
  ever: TotalsRow & { since: string | null };
  attention: { disputed: number; refund_owed: number };
  days: DayRow[];
  products: ProductRow[];
  countries: CountryRow[];
  buyers: BuyerRow[];
  checkouts: CheckoutsRow;
  coinItems: CoinItemRow[];
  coinTotals: CoinTotalsRow;
}

export interface PurchaseRow {
  id: string;
  user_id: string;
  nickname: string | null;
  email: string | null;
  country: string | null;
  slug: string;
  name: string;
  type: string;
  platform: Platform;
  state: SaleState;
  price: number;
  returned: number;
  tier: string | null;
  card_country: string | null;
  opened_at: Date;
  paid_at: Date | null;
  payment_intent: string | null;
  coins: number | null;
  freezes: number | null;
  items: string[] | null;
  packs: string[] | null;
}

type Tx = typeof sql;

/** Every real-money purchase of this environment's kind, one row each, with its state and what was given back. */
const cash = (tx: Tx, mode: MoneyMode) => tx`
  cash AS MATERIALIZED (
    SELECT r.*,
           CASE
             -- Charged but never granted. The log says a refund was asked for, not that it arrived: only Stripe knows that.
             WHEN NOT r.was_paid AND r.tier_check->>'outcome' = 'refunded' THEN
               CASE WHEN EXISTS (SELECT 1 FROM store_transaction_logs l WHERE l.purchase_id = r.id AND l.reason = 'ineligible_capture_refunded')
                    THEN 'refund_sent' ELSE 'refund_owed' END
             WHEN NOT r.was_paid AND r.tier_check->>'reason' = 'tier_mismatch' THEN 'card_country'
             WHEN r.status = 'failed' THEN 'not_paid'
             WHEN r.status = 'pending' THEN 'open'
             -- A lost dispute with a refund still on its way also reads as open until the refund settles: the row keeps
             -- one flag for both, and hiding an open dispute would be worse.
             WHEN r.disputed AND r.provisional THEN 'disputed'
             WHEN r.disputed THEN 'dispute_lost'
             WHEN r.all_back THEN 'refunded'
             WHEN r.grant_result ? 'duplicateOf' OR r.grant_result ? 'redundantOf' OR r.grant_result @> '{"nothingLeft":true}' THEN 'refund_owed'
             WHEN r.returned > 0 THEN 'part_refunded'
             ELSE 'paid'
           END AS state
      FROM (
        SELECT p.id, p.user_id, p.product_id, p.status, p.amount_cents, p.created_at,
               COALESCE(p.stripe_payment_intent, p.tier_check->>'paymentIntentId') AS payment_intent,
               p.grant_quote, p.grant_result, p.tier_check,
               COALESCE(n.platform, 'web') AS platform,
               p.status IN ('completed', 'refunded') AS was_paid,
               COALESCE(p.fulfilled_at, p.created_at) AS paid_at,
               (COALESCE(p.fulfilled_at, p.created_at) AT TIME ZONE 'Asia/Tbilisi')::date AS paid_day,
               (p.created_at AT TIME ZONE 'Asia/Tbilisi')::date AS opened_day,
               COALESCE((p.clawback->>'disputedCents')::numeric, 0) > 0 AS disputed,
               p.clawback @> '{"provisional":true}' AS provisional,
               -- In the currency charged: as a share of the price, all but a few cents would round up to all of it.
               p.status = 'refunded' OR (COALESCE((p.clawback->>'receivedCents')::numeric, 0) > 0
                 AND COALESCE((p.clawback->>'refundedCents')::numeric, 0) + COALESCE((p.clawback->>'disputedCents')::numeric, 0)
                     >= (p.clawback->>'receivedCents')::numeric) AS all_back,
               CASE
                 WHEN p.status = 'refunded' THEN p.amount_cents
                 WHEN p.status = 'completed' AND COALESCE((p.clawback->>'receivedCents')::numeric, 0) > 0 THEN
                   LEAST(p.amount_cents, round(p.amount_cents
                     * (COALESCE((p.clawback->>'refundedCents')::numeric, 0) + COALESCE((p.clawback->>'disputedCents')::numeric, 0))
                     / (p.clawback->>'receivedCents')::numeric))::int
                 ELSE 0
               END AS returned
          FROM store_purchases p
          LEFT JOIN native_store_intents n ON n.purchase_id = p.id
         WHERE p.currency <> 'coins'
           AND CASE WHEN n.id IS NULL THEN starts_with(p.stripe_checkout_id, ${mode.live ? 'cs_live_' : 'cs_test_'})
                    ELSE n.sandbox = ${!mode.live} END
      ) r
  )`;

const sums = (tx: Tx) => tx`
  COALESCE(sum(c.amount_cents), 0)::int AS gross, COALESCE(sum(c.returned), 0)::int AS returned,
  count(*)::int AS sales, count(DISTINCT c.user_id)::int AS buyers`;

const productName = (tx: Tx) => tx`COALESCE(NULLIF(s.name->>'en', ''), s.slug)`;

/** A coin pack keeps its row when it is resized: name the one that was sold. */
const soldName = (tx: Tx) => tx`
  CASE WHEN s.type = 'coin_pack' AND (c.grant_quote->>'coins')::int > 0
       THEN to_char((c.grant_quote->>'coins')::int, 'FM999,999,999') || ' Coins' ELSE ${productName(tx)} END`;

const inFilter = (tx: Tx, filter: PurchaseFilter) => {
  if (filter === 'bought') return tx`c.was_paid`;
  if (filter === 'returned') return tx`c.state IN ('disputed', 'dispute_lost', 'refunded', 'part_refunded', 'refund_owed', 'refund_sent')`;
  if (filter === 'unpaid') return tx`c.state IN ('open', 'not_paid', 'card_country')`;
  return tx`true`;
};

export const hqMoneyRepo = {
  /** `from`..`today` are Georgia days; `beforeFrom` starts the equally long period before it. */
  async sales(mode: MoneyMode, range: { beforeFrom: string; from: string; today: string }): Promise<SalesRows> {
    const { beforeFrom, from, today } = range;
    return withStatementTimeout(async (t) => {
      const tx = t as unknown as Tx;
      const [row] = await tx<SalesRows[]>`
        WITH ${cash(tx, mode)},
        paid AS (SELECT * FROM cash WHERE was_paid),
        now_paid AS (SELECT * FROM paid WHERE paid_day BETWEEN ${from}::date AND ${today}::date)
        SELECT
          (SELECT to_jsonb(x) FROM (SELECT ${sums(tx)} FROM paid c WHERE c.paid_day = ${today}::date) x) AS today,
          (SELECT to_jsonb(x) FROM (SELECT ${sums(tx)} FROM now_paid c) x) AS period,
          (SELECT to_jsonb(x) FROM (SELECT ${sums(tx)} FROM paid c WHERE c.paid_day >= ${beforeFrom}::date AND c.paid_day < ${from}::date) x) AS before,
          (SELECT to_jsonb(x) FROM (SELECT ${sums(tx)}, min(c.paid_day)::text AS since FROM paid c) x) AS ever,
          (SELECT to_jsonb(x) FROM (
             SELECT count(*) FILTER (WHERE c.state = 'disputed')::int AS disputed,
                    count(*) FILTER (WHERE c.state = 'refund_owed')::int AS refund_owed FROM cash c) x) AS attention,
          (SELECT jsonb_agg(x ORDER BY x.day) FROM (
             SELECT d::date::text AS day, COALESCE(sum(c.amount_cents), 0)::int AS gross,
                    COALESCE(sum(c.returned), 0)::int AS returned, count(c.id)::int AS sales
               FROM generate_series(${from}::date, ${today}::date, interval '1 day') d
               LEFT JOIN now_paid c ON c.paid_day = d::date
              GROUP BY d) x) AS days,
          (SELECT COALESCE(jsonb_agg(x ORDER BY x.gross DESC, x.sales DESC, x.slug, x.name), '[]') FROM (
             SELECT s.slug, ${soldName(tx)} AS name, s.type, ${sums(tx)}
               FROM now_paid c JOIN store_products s ON s.id = c.product_id GROUP BY s.id, 2) x) AS products,
          (SELECT COALESCE(jsonb_agg(x ORDER BY x.gross DESC, x.country), '[]') FROM (
             SELECT NULLIF(upper(btrim(u.country)), '') AS country, ${sums(tx)}
               FROM now_paid c JOIN users u ON u.id = c.user_id GROUP BY 1) x) AS countries,
          (SELECT COALESCE(jsonb_agg(x ORDER BY x.gross - x.returned DESC, x.last_at DESC), '[]') FROM (
             SELECT c.user_id, u.nickname, u.email, NULLIF(upper(btrim(u.country)), '') AS country,
                    count(*)::int AS sales, sum(c.amount_cents)::int AS gross, sum(c.returned)::int AS returned, max(c.paid_at) AS last_at
               FROM now_paid c JOIN users u ON u.id = c.user_id
              GROUP BY c.user_id, u.id ORDER BY sum(c.amount_cents - c.returned) DESC, max(c.paid_at) DESC LIMIT 10) x) AS buyers,
          (SELECT to_jsonb(x) FROM (
             SELECT count(*)::int AS opened, count(*) FILTER (WHERE c.was_paid)::int AS paid,
                    count(*) FILTER (WHERE c.state = 'card_country')::int AS card_country
               FROM cash c WHERE c.platform = 'web' AND c.opened_day BETWEEN ${from}::date AND ${today}::date) x) AS checkouts`;
      const [coins] = await tx<Pick<SalesRows, 'coinItems' | 'coinTotals'>[]>`
        WITH bought AS MATERIALIZED (
          SELECT p.product_id, p.user_id, p.amount_cents
            FROM store_purchases p JOIN users u ON u.id = p.user_id
           WHERE p.currency = 'coins' AND p.status = 'completed' AND NOT u.is_ai
             AND p.created_at >= ${from}::date::timestamp AT TIME ZONE 'Asia/Tbilisi'
             AND p.created_at < (${today}::date + 1)::timestamp AT TIME ZONE 'Asia/Tbilisi'
        )
        SELECT
          (SELECT COALESCE(jsonb_agg(x ORDER BY x.coins DESC, x.slug), '[]') FROM (
             SELECT s.slug, ${productName(tx)} AS name, s.type, count(*)::int AS units,
                    count(DISTINCT b.user_id)::int AS buyers, sum(b.amount_cents)::bigint AS coins
               FROM bought b JOIN store_products s ON s.id = b.product_id
              GROUP BY s.id ORDER BY sum(b.amount_cents) DESC, s.slug LIMIT 15) x) AS "coinItems",
          (SELECT to_jsonb(x) FROM (
             SELECT count(*)::int AS units, count(DISTINCT user_id)::int AS buyers, COALESCE(sum(amount_cents), 0)::bigint AS coins
               FROM bought) x) AS "coinTotals"`;
      return { ...row!, ...coins! };
    });
  },

  /** One page of purchases, newest first, and how many the filter holds. */
  async purchases(mode: MoneyMode, filter: PurchaseFilter, limit: number, offset: number): Promise<{ total: number; rows: PurchaseRow[] }> {
    return withStatementTimeout(async (t) => {
      const tx = t as unknown as Tx;
      const [count] = await tx<{ n: number }[]>`WITH ${cash(tx, mode)} SELECT count(*)::int AS n FROM cash c WHERE ${inFilter(tx, filter)}`;
      const rows = await tx<PurchaseRow[]>`
        WITH ${cash(tx, mode)},
        page AS (
          SELECT * FROM cash c WHERE ${inFilter(tx, filter)}
           ORDER BY c.created_at DESC, c.id LIMIT ${limit} OFFSET ${offset}
        )
        SELECT c.id::text, c.user_id::text, u.nickname, u.email, NULLIF(upper(btrim(u.country)), '') AS country,
               s.slug, s.type, c.platform, c.state, c.amount_cents AS price, c.returned,
               c.grant_quote->>'tier' AS tier, c.tier_check->>'cardCountry' AS card_country,
               c.created_at AS opened_at, CASE WHEN c.was_paid THEN c.paid_at END AS paid_at,
               c.payment_intent,
               ${soldName(tx)} AS name,
               (c.grant_result->>'totalCoins')::int AS coins, (c.grant_result->>'freezes')::int AS freezes,
               (SELECT array_agg(COALESCE(NULLIF(i.name->>'en', ''), g.item->>'slug') ORDER BY g.n)
                  FROM jsonb_array_elements(c.grant_result->'items') WITH ORDINALITY g(item, n)
                  LEFT JOIN store_products i ON i.slug = g.item->>'slug') AS items,
               (SELECT array_agg(k ORDER BY k) FROM jsonb_array_elements_text(c.grant_result->'packs') k) AS packs
          FROM page c JOIN users u ON u.id = c.user_id JOIN store_products s ON s.id = c.product_id
         ORDER BY c.created_at DESC, c.id`;
      return { total: count!.n, rows: [...rows] };
    });
  },
};
