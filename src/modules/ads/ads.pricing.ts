/**
 * Prices and estimates. A port of the approved prototype's maths (`unitPrice`, `linePrice`, `estimate` in data.js and
 * `calc` in app.js) from dollars to integer cents. Pure: everything it needs is passed in.
 */
import type { Inventory, LineInput, Market, Placement, RateCard, ShareSetting } from './ads.types.js';

/** Board impressions a week for one placement in one market, before the share of the loop. */
export function weeklyImpressions(placement: Placement, marketCode: string, inventory: Inventory): number {
  return (inventory.bases[placement.base] ?? 0) * (inventory.share[marketCode] ?? 0) * placement.coverage;
}

function roundTo(cents: number, pricing: RateCard['settings']['pricing']): number {
  return Math.max(pricing.minCents, Math.round(cents / pricing.roundCents) * pricing.roundCents);
}

export function shareOf(shares: ShareSetting[], slots: number): ShareSetting {
  return shares.find((s) => s.slots === slots) ?? shares[0] ?? { slots: 1, mult: 1 };
}

/** Weekly price of one unit of a placement in a market. */
export function unitPriceCents(placement: Placement, market: Market, card: RateCard): number {
  const rate = placement.rates[market.tier] ?? 0;
  return roundTo((weeklyImpressions(placement, market.code, card.inventory) / 1000) * rate, card.settings.pricing);
}

/** Weekly price of a line: boards scale with the share of the loop, everything else is one unit. */
export function linePriceCents(placement: Placement, market: Market, slots: number, card: RateCard): number {
  const unit = unitPriceCents(placement, market, card);
  return placement.kind === 'board'
    ? roundTo(unit * shareOf(card.settings.shares, slots).mult, card.settings.pricing)
    : unit;
}

export interface LineEstimate { impressions: number; people: number; hours: number }

/** What one line delivers in one market in one week. */
export function estimateLine(placement: Placement, market: Market, slots: number, card: RateCard): LineEstimate {
  const shown = weeklyImpressions(placement, market.code, card.inventory);
  // A slot comes round every loop, so even one slot is seen in nearly every match.
  const reach = placement.kind === 'board' ? Math.min(1, 0.9 + 0.1 * (slots / card.settings.loop.slots)) : 1;
  const impressions = shown * reach * card.settings.estimate.inViewRate;
  return {
    impressions,
    // People reached: never more than the market's weekly visitors.
    people: Math.min(impressions / placement.freq, (card.inventory.weekVisitors[market.code] ?? 0) * 0.9),
    hours: placement.kind === 'board' ? (shown * card.settings.loop.secondsPerMatchPerSlot * slots) / 3600 : 0,
  };
}

export interface QuoteRow {
  placementId: string;
  slots: number;
  market: string;
  weekPriceCents: number;
  totalCents: number;
  /** Estimates for one week of this line in this market. */
  impressions: number;
  people: number;
  hours: number;
}

export interface Quote {
  rows: QuoteRow[];
  weeks: number;
  grossCents: number;
  discountCents: number;
  totalCents: number;
  impressions: { low: number; high: number };
  people: { low: number; high: number };
  hours: { low: number; high: number };
  /** Mid estimate of viewable impressions for the whole campaign. */
  estimatedImpressions: number;
  promiseImpressions: number;
  cpmCents: number;
}

export class QuoteInputError extends Error {}

function resolve(card: RateCard, lines: LineInput[], marketCodes: string[]) {
  const seen = new Set<string>();
  const resolvedLines = lines.map((line) => {
    const placement = card.placements.find((p) => p.id === line.placementId && p.enabled);
    if (!placement) throw new QuoteInputError(`Placement "${line.placementId}" is not available`);
    if (seen.has(placement.id)) throw new QuoteInputError(`Placement "${placement.id}" is listed twice`);
    seen.add(placement.id);
    const slots = placement.kind === 'board' ? line.slots : 1;
    if (placement.kind === 'board' && !card.settings.shares.some((s) => s.slots === slots && slots <= placement.capacity)) {
      throw new QuoteInputError(`Stadium boards are sold as ${card.settings.shares.map((s) => s.slots).join(', ')} slots`);
    }
    return { placement, slots };
  });
  const markets = [...new Set(marketCodes)].map((code) => {
    const market = card.markets.find((m) => m.code === code && m.enabled);
    if (!market) throw new QuoteInputError(`Market "${code}" is not available`);
    return market;
  });
  return { resolvedLines, markets };
}

/** The price and the estimate of a campaign: lines × markets × weeks. */
export function quote(card: RateCard, lines: LineInput[], marketCodes: string[], weekCount: number): Quote {
  const { resolvedLines, markets } = resolve(card, lines, marketCodes);
  const { pricing, estimate } = card.settings;
  const weeks = Math.max(0, Math.floor(weekCount));
  const rows: QuoteRow[] = [];
  let gross = 0;
  let impressions = 0;
  let hours = 0;
  const peopleByMarket = new Map<string, number>();
  for (const { placement, slots } of resolvedLines) {
    for (const market of markets) {
      const price = linePriceCents(placement, market, slots, card);
      const e = estimateLine(placement, market, slots, card);
      rows.push({
        placementId: placement.id,
        slots,
        market: market.code,
        weekPriceCents: price,
        totalCents: price * weeks,
        impressions: Math.round(e.impressions),
        people: Math.round(e.people),
        hours: Math.round(e.hours * 10) / 10,
      });
      gross += price * weeks;
      impressions += e.impressions * weeks;
      hours += e.hours * weeks;
      peopleByMarket.set(market.code, Math.max(peopleByMarket.get(market.code) ?? 0, e.people));
    }
  }
  // The same people come back week after week: each extra week adds 45% new ones.
  const people = [...peopleByMarket.values()].reduce((a, b) => a + b, 0) * (weeks ? 1 + 0.45 * (weeks - 1) : 0);
  const discount = markets.length >= pricing.multiMarketMin ? pricing.multiMarketDiscount : 0;
  const total = Math.round(gross * (1 - discount));
  const range = (n: number, digits = 0) => {
    const f = 10 ** digits;
    return { low: Math.round(n * estimate.low * f) / f, high: Math.round(n * estimate.high * f) / f };
  };
  return {
    rows,
    weeks,
    grossCents: gross,
    discountCents: gross - total,
    totalCents: total,
    impressions: range(impressions),
    people: range(people),
    hours: range(hours, 1),
    estimatedImpressions: Math.round(impressions),
    promiseImpressions: Math.floor(estimate.low * impressions),
    cpmCents: impressions > 0 ? Math.round((total / impressions) * 1000) : 0,
  };
}

/**
 * One booking per line × market × week with its share of the campaign price. The multi-market discount is spread
 * over the rows and the rounding remainder goes to the last one, so the bookings always add up to the price.
 */
export function bookingRows(q: Quote, weekStarts: string[]): Array<{ placementId: string; market: string; weekStart: string; units: number; priceCents: number }> {
  const out: Array<{ placementId: string; market: string; weekStart: string; units: number; priceCents: number }> = [];
  const factor = q.grossCents > 0 ? q.totalCents / q.grossCents : 1;
  let sum = 0;
  for (const row of q.rows) {
    for (const weekStart of weekStarts) {
      const priceCents = Math.round(row.weekPriceCents * factor);
      sum += priceCents;
      out.push({ placementId: row.placementId, market: row.market, weekStart, units: row.slots, priceCents });
    }
  }
  if (out.length > 0) out[out.length - 1].priceCents += q.totalCents - sum;
  return out;
}

/** Credit pays first, then cash. `shortCents` > 0 when the two together do not cover the price. */
export function splitPayment(priceCents: number, balance: { cashCents: number; creditCents: number }): { creditCents: number; cashCents: number; shortCents: number } {
  const creditCents = Math.min(priceCents, Math.max(0, balance.creditCents));
  const rest = priceCents - creditCents;
  const cashCents = Math.min(rest, Math.max(0, balance.cashCents));
  return { creditCents, cashCents, shortCents: rest - cashCents };
}

/**
 * Credit owed when a finished campaign delivered fewer viewable impressions than promised.
 *
 * `activeShare` is the part of the booked time the campaign was not paused by its advertiser (1 = never paused).
 * Both the promise and the price at stake shrink with it: a campaign paused for 90% of its flight was promised 10% of
 * the impressions and can get back at most 10% of the price; one paused throughout gets nothing.
 */
export function shortfallCreditCents(priceCents: number, promised: number, delivered: number, activeShare = 1): number {
  const share = Math.min(1, Math.max(0, activeShare));
  const due = promised * share;
  if (due <= 0 || delivered >= due) return 0;
  return Math.round(priceCents * share * (1 - Math.max(0, delivered) / due));
}
