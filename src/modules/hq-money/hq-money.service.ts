import { z } from 'zod';
import { config } from '../../core/config.js';
import { ttlCache } from '../hq/hq.cache.js';
import { addDays, tbilisiDay } from '../partner-stats/partner-days.js';
import { hqMoneyRepo, type PurchaseRow, type SalesRows, type TotalsRow } from './hq-money.repo.js';
import { readStripeMoney, type StripeMoney } from './hq-money.stripe.js';

/** HQ → Money (owner, 2026-12-21): what players pay us, who bought what, and what Stripe holds and charges. */

export const moneyQuerySchema = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) });
export type MoneyQuery = z.infer<typeof moneyQuerySchema>;

export const PAGE_SIZE = 50;
export const purchasesQuerySchema = z.object({
  filter: z.enum(['all', 'bought', 'returned', 'unpaid']).default('all'),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});
export type PurchasesQuery = z.infer<typeof purchasesQuerySchema>;

export interface MoneyTotals { grossCents: number; returnedCents: number; netCents: number; sales: number; buyers: number }

const totals = (r: TotalsRow): MoneyTotals => ({
  grossCents: r.gross, returnedCents: r.returned, netCents: r.gross - r.returned, sales: r.sales, buyers: r.buyers,
});

const mode = () => ({ live: config.NODE_ENV === 'prod' });

/** Pure shaping (exported for tests). */
export function buildSales(rows: SalesRows, range: { from: string; today: string; days: number }, now: Date) {
  return {
    generatedAt: now.toISOString(),
    timezone: 'Asia/Tbilisi' as const,
    /** Off production every sale is a Stripe test payment. */
    live: mode().live,
    selling: config.REAL_MONEY_ENABLED,
    ...range,
    totals: {
      today: totals(rows.today),
      period: totals(rows.period),
      before: totals(rows.before),
      ever: { ...totals(rows.ever), since: rows.ever.since },
    },
    attention: { disputed: rows.attention.disputed, refundOwed: rows.attention.refund_owed },
    checkouts: { opened: rows.checkouts.opened, paid: rows.checkouts.paid, cardCountry: rows.checkouts.card_country },
    series: rows.days.map((d) => ({ day: d.day, grossCents: d.gross, returnedCents: d.returned, netCents: d.gross - d.returned, sales: d.sales })),
    products: rows.products.map((p) => ({ slug: p.slug, name: p.name, type: p.type, ...totals(p) })),
    countries: rows.countries.map((c) => ({ country: c.country, ...totals(c) })),
    buyers: rows.buyers.map((b) => ({
      userId: b.user_id, nickname: b.nickname, email: b.email, country: b.country, sales: b.sales,
      netCents: b.gross - b.returned, lastAt: new Date(b.last_at).toISOString(),
    })),
    coins: { ...rows.coinTotals, items: rows.coinItems },
  };
}
export type HqMoney = ReturnType<typeof buildSales>;

const purchase = (r: PurchaseRow) => ({
  id: r.id,
  userId: r.user_id,
  nickname: r.nickname,
  email: r.email,
  country: r.country,
  product: { slug: r.slug, name: r.name, type: r.type },
  platform: r.platform,
  state: r.state,
  priceCents: r.price,
  returnedCents: r.returned,
  reducedPrice: r.tier === 'reduced',
  cardCountry: r.card_country,
  openedAt: r.opened_at.toISOString(),
  paidAt: r.paid_at?.toISOString() ?? null,
  paymentIntent: r.payment_intent,
  got: { coins: r.coins ?? 0, freezes: r.freezes ?? 0, items: r.items ?? [], packs: r.packs ?? [] },
});
export type HqPurchase = ReturnType<typeof purchase>;
interface PurchasesPage { total: number; page: number; pageSize: number; items: HqPurchase[] }

const salesCache = ttlCache<string, HqMoney>(30_000);
const purchasesCache = ttlCache<string, PurchasesPage>(20_000);
// A part Stripe did not answer is asked for again on the next load; a missing right stays.
const stripeCache = ttlCache<string, StripeMoney>(5 * 60_000, Date.now, (m) => [m.balance, m.payouts, m.activity].every((part) => part.status !== 'error'));

function rangeOf(days: number, now: Date) {
  const today = tbilisiDay(now);
  return { today, days, from: addDays(today, 1 - days), beforeFrom: addDays(today, 1 - 2 * days) };
}

export const hqMoneyService = {
  sales({ days }: MoneyQuery, now = new Date()): Promise<HqMoney> {
    const { beforeFrom, ...range } = rangeOf(days, now);
    return salesCache.get(`${range.today}:${days}`, async () =>
      buildSales(await hqMoneyRepo.sales(mode(), { beforeFrom, from: range.from, today: range.today }), range, now));
  },

  purchases({ filter, page }: PurchasesQuery): Promise<PurchasesPage> {
    return purchasesCache.get(`${filter}:${page}`, async () => {
      const { total, rows } = await hqMoneyRepo.purchases(mode(), filter, PAGE_SIZE, (page - 1) * PAGE_SIZE);
      return { total, page, pageSize: PAGE_SIZE, items: rows.map(purchase) };
    });
  },

  /** Stripe's own figures since the first of the last `days` Georgia days. */
  stripe({ days }: MoneyQuery, now = new Date()): Promise<StripeMoney> {
    const { today, from } = rangeOf(days, now);
    return stripeCache.get(`${today}:${days}`, () => readStripeMoney(new Date(`${from}T00:00:00+04:00`)));
  },

  clearCache(): void {
    salesCache.clear();
    purchasesCache.clear();
    stripeCache.clear();
  },
};
