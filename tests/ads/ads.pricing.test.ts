import { describe, expect, it } from 'vitest';
import {
  bookingRows, estimateLine, linePriceCents, quote, QuoteInputError, shortfallCreditCents, splitPayment, unitPriceCents,
  weeklyImpressions,
} from '../../src/modules/ads/ads.pricing.js';
import { rateCard } from './ads.fixtures.js';

const card = rateCard();
const market = (code: string) => card.markets.find((m) => m.code === code)!;
const placement = (id: string) => card.placements.find((p) => p.id === id)!;
const dollars = (cents: number) => cents / 100;

describe('ads pricing (port of the prototype maths)', () => {
  it('prices one board slot a week in every market like the prototype', () => {
    const expected: Record<string, number> = { tr: 240, br: 100, gb: 160, es: 115, ar: 50, us: 110, in: 55, ge: 70, de: 60, row: 355 };
    for (const [code, usd] of Object.entries(expected)) {
      expect([code, dollars(unitPriceCents(placement('boards'), market(code), card))]).toEqual([code, usd]);
      expect(dollars(linePriceCents(placement('boards'), market(code), 1, card))).toBe(usd);
    }
  });

  it('prices shares of the loop and the other placements like the prototype', () => {
    expect(dollars(linePriceCents(placement('boards'), market('ge'), 2, card))).toBe(135);
    expect(dollars(linePriceCents(placement('boards'), market('tr'), 8, card))).toBe(1320);
    expect(dollars(linePriceCents(placement('queue'), market('tr'), 1, card))).toBe(80);
    expect(dollars(linePriceCents(placement('queue'), market('gb'), 1, card))).toBe(55);
    expect(dollars(linePriceCents(placement('tifo'), market('tr'), 1, card))).toBe(135);
    // A card is one unit whatever `slots` says.
    expect(linePriceCents(placement('queue'), market('tr'), 8, card)).toBe(8000);
  });

  it('never prices below the minimum and rounds to the step', () => {
    const tiny = { ...card, inventory: { ...card.inventory, share: { ...card.inventory.share, de: 0.0001 } } };
    expect(unitPriceCents(placement('boards'), market('de'), tiny)).toBe(4000);
    for (const m of card.markets) for (const p of card.placements) expect(unitPriceCents(p, m, card) % 500).toBe(0);
  });

  it('estimates a line: impressions, people capped by the market, board hours', () => {
    const boards = placement('boards');
    const shown = weeklyImpressions(boards, 'tr', card.inventory);
    expect(shown).toBeCloseTo(66756 * (8030 / 53168), 6);
    const one = estimateLine(boards, market('tr'), 1, card);
    expect(one.impressions).toBeCloseTo(shown * (0.9 + 0.1 / 8) * 0.93, 6);
    expect(one.people).toBeCloseTo(one.impressions / 2.9, 6);
    expect(one.hours).toBeCloseTo((shown * 40) / 3600, 6);
    const all = estimateLine(boards, market('tr'), 8, card);
    expect(all.impressions).toBeCloseTo(shown * 0.93, 6);
    expect(all.hours).toBeCloseTo((shown * 40 * 8) / 3600, 6);
    // The home billboard would reach more people than the market has: capped at 90% of its weekly visitors.
    const home = estimateLine(placement('home'), market('ge'), 1, { ...card, placements: card.placements.map((p) => ({ ...p, freq: 0.01 })) });
    expect(estimateLine({ ...placement('home'), freq: 0.01 }, market('ge'), 1, card).people).toBeCloseTo(2328 * 0.9, 6);
    expect(home.hours).toBe(0);
  });

  it('quotes a campaign: lines × markets × weeks, the same sums as the prototype calc()', () => {
    const q = quote(card, [{ placementId: 'boards', slots: 2 }, { placementId: 'queue', slots: 1 }], ['ge', 'tr'], 3);
    const boardsGe = 13500, boardsTr = linePriceCents(placement('boards'), market('tr'), 2, card), queueGe = linePriceCents(placement('queue'), market('ge'), 1, card), queueTr = 8000;
    expect(q.rows.map((r) => [r.placementId, r.market, r.weekPriceCents, r.totalCents])).toEqual([
      ['boards', 'ge', boardsGe, boardsGe * 3], ['boards', 'tr', boardsTr, boardsTr * 3],
      ['queue', 'ge', queueGe, queueGe * 3], ['queue', 'tr', queueTr, queueTr * 3],
    ]);
    expect(q.grossCents).toBe((boardsGe + boardsTr + queueGe + queueTr) * 3);
    expect(q.discountCents).toBe(0);
    expect(q.totalCents).toBe(q.grossCents);
    const e = (p: string, m: string, s: number) => estimateLine(placement(p), market(m), s, card);
    const impressions = (e('boards', 'ge', 2).impressions + e('boards', 'tr', 2).impressions + e('queue', 'ge', 1).impressions + e('queue', 'tr', 1).impressions) * 3;
    expect(q.estimatedImpressions).toBe(Math.round(impressions));
    expect(q.impressions).toEqual({ low: Math.round(impressions * 0.8), high: Math.round(impressions * 1.15) });
    expect(q.promiseImpressions).toBe(Math.floor(impressions * 0.8));
    const people = (Math.max(e('boards', 'ge', 2).people, e('queue', 'ge', 1).people) + Math.max(e('boards', 'tr', 2).people, e('queue', 'tr', 1).people)) * (1 + 0.45 * 2);
    expect(q.people).toEqual({ low: Math.round(people * 0.8), high: Math.round(people * 1.15) });
    expect(q.cpmCents).toBe(Math.round((q.totalCents / impressions) * 1000));
  });

  it('takes 15% off from five markets and keeps the bookings equal to the price', () => {
    const four = quote(card, [{ placementId: 'boards', slots: 1 }], ['tr', 'br', 'gb', 'es'], 1);
    expect(four.discountCents).toBe(0);
    const five = quote(card, [{ placementId: 'boards', slots: 1 }], ['tr', 'br', 'gb', 'es', 'ar'], 2);
    expect(five.grossCents).toBe((24000 + 10000 + 16000 + 11500 + 5000) * 2);
    expect(five.totalCents).toBe(Math.round(five.grossCents * 0.85));
    expect(five.discountCents).toBe(five.grossCents - five.totalCents);
    const rows = bookingRows(five, ['2027-01-04', '2027-01-11']);
    expect(rows).toHaveLength(10);
    expect(rows.reduce((a, r) => a + r.priceCents, 0)).toBe(five.totalCents);
    expect(rows.every((r) => r.units === 1)).toBe(true);
  });

  it('keeps the bookings equal to the price when the discount does not divide evenly', () => {
    const odd = { ...card, settings: { ...card.settings, pricing: { ...card.settings.pricing, multiMarketMin: 1, multiMarketDiscount: 0.3333 } } };
    const q = quote(odd, [{ placementId: 'boards', slots: 1 }, { placementId: 'home', slots: 1 }], ['tr', 'ge', 'de'], 3);
    expect(bookingRows(q, ['2027-01-04', '2027-01-11', '2027-01-18']).reduce((a, r) => a + r.priceCents, 0)).toBe(q.totalCents);
  });

  it('refuses unknown, disabled or repeated placements, unknown markets and board shares that are not sold', () => {
    expect(() => quote(card, [{ placementId: 'nope', slots: 1 }], ['tr'], 1)).toThrow(QuoteInputError);
    expect(() => quote(card, [{ placementId: 'boards', slots: 3 }], ['tr'], 1)).toThrow(QuoteInputError);
    expect(() => quote(card, [{ placementId: 'boards', slots: 1 }, { placementId: 'boards', slots: 2 }], ['tr'], 1)).toThrow(QuoteInputError);
    expect(() => quote(card, [{ placementId: 'boards', slots: 1 }], ['xx'], 1)).toThrow(QuoteInputError);
    const off = { ...card, markets: card.markets.map((m) => (m.code === 'tr' ? { ...m, enabled: false } : m)) };
    expect(() => quote(off, [{ placementId: 'boards', slots: 1 }], ['tr'], 1)).toThrow(QuoteInputError);
  });

  it('is empty, not broken, for an order with nothing in it', () => {
    const q = quote(card, [], [], 0);
    expect([q.totalCents, q.promiseImpressions, q.cpmCents, q.people.low]).toEqual([0, 0, 0, 0]);
  });
});

describe('ads money maths', () => {
  it('pays from credit first, then cash, and reports what is missing', () => {
    expect(splitPayment(10000, { cashCents: 50000, creditCents: 4000 })).toEqual({ creditCents: 4000, cashCents: 6000, shortCents: 0 });
    expect(splitPayment(10000, { cashCents: 0, creditCents: 25000 })).toEqual({ creditCents: 10000, cashCents: 0, shortCents: 0 });
    expect(splitPayment(10000, { cashCents: 1000, creditCents: 2000 })).toEqual({ creditCents: 2000, cashCents: 1000, shortCents: 7000 });
    expect(splitPayment(10000, { cashCents: -500, creditCents: -1 })).toEqual({ creditCents: 0, cashCents: 0, shortCents: 10000 });
  });

  it('credits the undelivered share of the price, and nothing when the promise was met', () => {
    expect(shortfallCreditCents(100000, 1000, 750)).toBe(25000);
    expect(shortfallCreditCents(100000, 1000, 0)).toBe(100000);
    expect(shortfallCreditCents(100000, 1000, 1000)).toBe(0);
    expect(shortfallCreditCents(100000, 1000, 5000)).toBe(0);
    expect(shortfallCreditCents(100000, 0, 0)).toBe(0);
    expect(shortfallCreditCents(9999, 3, 1)).toBe(6666);
  });
});
