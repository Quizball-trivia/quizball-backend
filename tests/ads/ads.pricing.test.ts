import { describe, expect, it } from 'vitest';
import {
  boughtImpressions, cellSpendCents, cpmCentsOf, paceOf, plannedInside, quote, QuoteInputError, settleHold, splitBudget, splitPayment,
  weeklyImpressions, type PlannedCell,
} from '../../src/modules/ads/ads.pricing.js';
import { rateCard } from './ads.fixtures.js';

const card = rateCard();
const market = (code: string) => card.markets.find((m) => m.code === code)!;
const placement = (id: string) => card.placements.find((p) => p.id === id)!;
const TODAY = '2027-01-01';
/** A fortnight that starts a week from today. */
const START = '2027-01-08';
const END = '2027-01-21';
const order = (over: Partial<Parameters<typeof quote>[1]> = {}) => ({
  lines: [{ placementId: 'boards' }], markets: ['tr'], startsOn: START, endsOn: END, budgetCents: 20000, ...over,
});
const codes = (q: ReturnType<typeof quote>) => q.problems.map((p) => p.code);

describe('ads CPM prices', () => {
  it('prices a placement in a market at the rate of the market\'s tier', () => {
    const boards = Object.fromEntries(card.markets.map((m) => [m.code, cpmCentsOf(placement('boards'), m)]));
    expect(boards).toEqual({ tr: 2400, br: 1400, gb: 3200, es: 3200, ar: 1400, us: 3200, in: 1400, ge: 2400, de: 3200, row: 1400 });
    expect([cpmCentsOf(placement('queue'), market('gb')), cpmCentsOf(placement('tifo'), market('tr')), cpmCentsOf(placement('home'), market('br'))]).toEqual([1400, 3200, 400]);
    // No rate for the tier: no price, so nothing is sold.
    expect(cpmCentsOf({ ...placement('boards'), rates: [3200] }, market('tr'))).toBe(0);
  });

  it('splits a budget over cells by inventory value, in cents that always add up to the budget', () => {
    expect(splitBudget(10000, [1, 1, 2])).toEqual([2500, 2500, 5000]);
    // Three equal cells: the odd cent goes to the largest (the first of equals).
    expect(splitBudget(10000, [1, 1, 1])).toEqual([3334, 3333, 3333]);
    // A cell without inventory gets nothing.
    expect(splitBudget(5000, [3, 0, 1])).toEqual([3750, 0, 1250]);
    expect(splitBudget(5000, [0, 0])).toEqual([0, 0]);
    expect(splitBudget(0, [1, 2])).toEqual([0, 0]);
    // Rounding up everywhere can overshoot: the difference is taken back, and no cell ever goes below zero.
    expect(splitBudget(5, Array(10).fill(1))).toEqual([0, 0, 0, 0, 0, 1, 1, 1, 1, 1]);
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 2000; i += 1) {
      const budget = Math.floor(next() * 5_000_000);
      const weights = Array.from({ length: 1 + Math.floor(next() * 60) }, () => (next() < 0.1 ? 0 : next() * 1e7));
      const parts = splitBudget(budget, weights);
      const sum = parts.reduce((a, b) => a + b, 0);
      expect(sum).toBe(weights.some((w) => w > 0) ? budget : 0);
      expect(parts.every((p, n) => Number.isInteger(p) && p >= 0 && (weights[n] > 0 || p === 0))).toBe(true);
    }
  });

  it('works a cell out: bought, forecast, open and planned impressions', () => {
    const q = quote(card, order(), TODAY);
    const weekly = weeklyImpressions(placement('boards'), 'tr', card.inventory);
    expect(weekly).toBeCloseTo(66756 * (8030 / 53168), 6);
    const forecast = ((weekly * 14) / 7) * 0.93;
    const open = Math.floor(forecast * 0.85);
    expect(q.rows).toEqual([{
      placementId: 'boards', market: 'tr', cpmCents: 2400, budgetCents: 20000,
      boughtImpressions: 8333, forecastImpressions: Math.round(forecast), openImpressions: open, plannedImpressions: 8333,
    }]);
    expect(q).toMatchObject({
      budgetCents: 20000, expectedSpendCents: 19999, limited: false, blendedCpmCents: 2400, days: 14,
      impressions: { low: Math.floor(8333 * 0.8), high: 8333 }, problems: [],
      dates: { minStart: '2027-01-03', maxEnd: '2027-04-01', minDays: 3, maxDays: 56 },
    });
    // The budget at which the cell is exactly full, in whole dollars.
    expect(q.maxUsefulBudgetCents).toBe(Math.ceil((open * 2400) / 1000 / 100) * 100);
    // People reached: planned / frequency, well under the market's visitors here.
    expect(q.people).toEqual({ low: Math.floor((8333 / 2.9) * 0.8), high: Math.floor(8333 / 2.9) });
  });

  it('gives each cell its share of one budget and the rows add up to it exactly', () => {
    const q = quote(card, order({ lines: [{ placementId: 'boards' }, { placementId: 'queue' }, { placementId: 'home' }], markets: ['tr', 'ge', 'gb', 'row'], budgetCents: 123457 }), TODAY);
    expect(q.rows.map((r) => `${r.placementId}:${r.market}`)).toEqual([
      'boards:tr', 'boards:ge', 'boards:gb', 'boards:row', 'queue:tr', 'queue:ge', 'queue:gb', 'queue:row', 'home:tr', 'home:ge', 'home:gb', 'home:row',
    ]);
    expect(q.rows.reduce((a, r) => a + r.budgetCents, 0)).toBe(123457);
    const weight = (p: string, m: string) => weeklyImpressions(placement(p), m, card.inventory) * cpmCentsOf(placement(p), market(m));
    const total = q.rows.reduce((a, r) => a + weight(r.placementId, r.market), 0);
    for (const r of q.rows) {
      expect(Math.abs(r.budgetCents - (123457 * weight(r.placementId, r.market)) / total)).toBeLessThanOrEqual(1);
      expect(r.boughtImpressions).toBe(Math.floor((r.budgetCents * 1000) / r.cpmCents));
      expect(r.plannedImpressions).toBe(Math.min(r.boughtImpressions, r.openImpressions));
    }
    expect(q.expectedSpendCents).toBe(q.rows.reduce((a, r) => a + Math.floor((r.plannedImpressions * r.cpmCents) / 1000), 0));
    expect(q.impressions.high).toBe(q.rows.reduce((a, r) => a + r.plannedImpressions, 0));
    expect(q.blendedCpmCents).toBe(Math.round((q.expectedSpendCents * 1000) / q.impressions.high));
  });

  it('plans no more than is open, says so through `limited`, and caps people by the market', () => {
    // $2,000 on the boards in Georgia for three days: far more than the three days have.
    const q = quote(card, order({ markets: ['ge'], endsOn: '2027-01-10', budgetCents: 200000 }), TODAY);
    const [row] = q.rows;
    expect(row.boughtImpressions).toBe(83333);
    expect(row.plannedImpressions).toBe(row.openImpressions);
    expect(row.openImpressions).toBe(Math.floor(((66756 * (2328 / 53168) * 3) / 7) * 0.93 * 0.85));
    expect(q.expectedSpendCents).toBe(Math.floor((row.openImpressions * 2400) / 1000));
    expect(q.limited).toBe(true);
    expect(q.maxUsefulBudgetCents).toBeLessThan(200000);
    expect(q.maxUsefulBudgetCents % 100).toBe(0);
    // Exactly the useful budget is no longer limited.
    expect(quote(card, order({ markets: ['ge'], endsOn: '2027-01-10', budgetCents: q.maxUsefulBudgetCents }), TODAY).limited).toBe(false);
    // The home billboard would reach more people than the market has: capped at 90% of its visitors, scaled to the flight.
    const home = quote({ ...card, placements: card.placements.map((p) => ({ ...p, freq: 0.01 })) }, order({ lines: [{ placementId: 'home' }], markets: ['ge'] }), TODAY);
    expect(home.people.high).toBe(Math.floor(2328 * 0.9 * (1 + 0.45 * (14 / 7 - 1))));
  });

  it('takes what other campaigns plan out of the open impressions, by the share of their days that overlap', () => {
    const free = quote(card, order(), TODAY).rows[0];
    const other = (over: Partial<PlannedCell>): PlannedCell => ({ placementId: 'boards', market: 'tr', plannedImpressions: 6000, startsOn: START, endsOn: END, ...over });
    const open = (others: PlannedCell[]) => quote(card, order(), TODAY, others).rows[0].openImpressions;
    const sellable = ((weeklyImpressions(placement('boards'), 'tr', card.inventory) * 14) / 7) * 0.93 * 0.85;
    expect(free.openImpressions).toBe(Math.floor(sellable));
    // The same flight: all of it counts.
    expect(open([other({})])).toBe(Math.floor(sellable - 6000));
    // A flight twice as long that covers ours: half of its impressions fall in our days.
    expect(open([other({ startsOn: '2027-01-01', endsOn: '2027-01-28' })])).toBe(Math.floor(sellable - 3000));
    // One that only shares our first week: 7 of its 14 days.
    expect(open([other({ startsOn: '2027-01-01', endsOn: '2027-01-14' })])).toBe(Math.floor(sellable - 3000));
    // Another market, another placement, or other dates: nothing.
    expect(open([other({ market: 'ge' }), other({ placementId: 'queue' }), other({ startsOn: '2027-02-01', endsOn: '2027-02-10' })])).toBe(free.openImpressions);
    // More planned than there is: nothing is open, nothing is planned, and the quote is limited (overbooking is allowed).
    const full = quote(card, order(), TODAY, [other({ plannedImpressions: 20000 }), other({ plannedImpressions: 20000 })]);
    expect(full.rows[0]).toMatchObject({ openImpressions: 0, plannedImpressions: 0, boughtImpressions: 8333 });
    expect(full).toMatchObject({ expectedSpendCents: 0, limited: true, blendedCpmCents: 0, maxUsefulBudgetCents: 0, impressions: { low: 0, high: 0 }, problems: [] });
    expect(plannedInside([other({})], 'boards', 'tr', '2027-01-21', '2027-01-25')).toBeCloseTo(6000 / 14, 9);
  });

  it('lists every problem with the dates and the budget, and still answers', () => {
    expect(codes(quote(card, order({ budgetCents: 4999 }), TODAY))).toEqual(['BUDGET_TOO_LOW']);
    expect(codes(quote(card, order({ budgetCents: 5000 }), TODAY))).toEqual([]);
    expect(codes(quote(card, order({ budgetCents: 5000001 }), TODAY))).toEqual(['BUDGET_TOO_HIGH']);
    expect(codes(quote(card, order({ budgetCents: 5000000, startsOn: '2027-01-03', endsOn: '2027-01-05' }), TODAY))).toEqual([]);
    expect(codes(quote(card, order({ startsOn: '2027-01-02', endsOn: '2027-01-04' }), TODAY))).toEqual(['START_TOO_SOON']);
    expect(codes(quote(card, order({ startsOn: '2027-03-30', endsOn: '2027-04-02' }), TODAY))).toEqual(['END_TOO_FAR']);
    expect(codes(quote(card, order({ endsOn: '2027-01-09' }), TODAY))).toEqual(['TOO_SHORT']);
    expect(codes(quote(card, order({ endsOn: '2027-03-05' }), TODAY))).toEqual(['TOO_LONG']);   // 57 days
    expect(codes(quote(card, order({ endsOn: '2027-03-04' }), TODAY))).toEqual([]);            // 56 days
    // Several at once, in a fixed order; a campaign without dates is too short and has no days.
    const many = quote(card, order({ budgetCents: 100, startsOn: '2027-01-01', endsOn: '2027-01-01' }), TODAY);
    expect(codes(many)).toEqual(['BUDGET_TOO_LOW', 'START_TOO_SOON', 'TOO_SHORT']);
    expect(many.rows[0]).toMatchObject({ budgetCents: 100, boughtImpressions: 41 });
    const undated = quote(card, order({ startsOn: null, endsOn: null }), TODAY);
    expect([codes(undated), undated.days, undated.rows[0].plannedImpressions]).toEqual([['TOO_SHORT'], 0, 0]);
    expect(codes(quote(card, order({ startsOn: END, endsOn: START }), TODAY))).toEqual(['TOO_SHORT']);
    for (const p of many.problems) expect(p.message).not.toMatch(/slot|share of voice|week price|promise|shortfall/i);
  });

  it('reports a cell without traffic or without a price, and gives it none of the budget', () => {
    const empty = { ...card, inventory: { ...card.inventory, share: { ...card.inventory.share, ge: 0 } } };
    const q = quote(empty, order({ markets: ['tr', 'ge'] }), TODAY);
    expect(q.problems).toEqual([{ code: 'NO_INVENTORY', message: expect.stringContaining('Georgia'), placementId: 'boards', market: 'ge' }]);
    expect(q.rows.map((r) => [r.market, r.budgetCents, r.boughtImpressions, r.plannedImpressions])).toEqual([['tr', 20000, 8333, 8333], ['ge', 0, 0, 0]]);
    const free = { ...card, placements: card.placements.map((p) => (p.id === 'boards' ? { ...p, rates: [3200, 0, 1400] } : p)) };
    const unpriced = quote(free, order(), TODAY);
    expect([codes(unpriced), unpriced.rows[0].budgetCents, unpriced.rows[0].boughtImpressions]).toEqual([['NO_INVENTORY'], 0, 0]);
  });

  it('refuses unknown, disabled or repeated placements and unknown markets', () => {
    expect(() => quote(card, order({ lines: [{ placementId: 'nope' }] }), TODAY)).toThrow(QuoteInputError);
    expect(() => quote(card, order({ lines: [{ placementId: 'boards' }, { placementId: 'boards' }] }), TODAY)).toThrow(QuoteInputError);
    expect(() => quote(card, order({ markets: ['xx'] }), TODAY)).toThrow(QuoteInputError);
    const off = { ...card, markets: card.markets.map((m) => (m.code === 'tr' ? { ...m, enabled: false } : m)) };
    expect(() => quote(off, order(), TODAY)).toThrow(QuoteInputError);
  });

  it('is empty, not broken, for an order with nothing in it', () => {
    const q = quote(card, { lines: [], markets: [], startsOn: null, endsOn: null, budgetCents: 0 }, TODAY);
    expect([q.rows, q.expectedSpendCents, q.blendedCpmCents, q.maxUsefulBudgetCents, q.people]).toEqual([[], 0, 0, 0, { low: 0, high: 0 }]);
    expect(codes(q)).toEqual(['BUDGET_TOO_LOW', 'TOO_SHORT']);
  });
});

describe('ads money maths', () => {
  it('pays from credit first, then cash, and reports what is missing', () => {
    expect(splitPayment(10000, { cashCents: 50000, creditCents: 4000 })).toEqual({ creditCents: 4000, cashCents: 6000, shortCents: 0 });
    expect(splitPayment(10000, { cashCents: 0, creditCents: 25000 })).toEqual({ creditCents: 10000, cashCents: 0, shortCents: 0 });
    expect(splitPayment(10000, { cashCents: 1000, creditCents: 2000 })).toEqual({ creditCents: 2000, cashCents: 1000, shortCents: 7000 });
    expect(splitPayment(10000, { cashCents: -500, creditCents: -1 })).toEqual({ creditCents: 0, cashCents: 0, shortCents: 10500 });
    // Cash below zero is owed first, however much ad credit there is; something free stays free.
    expect(splitPayment(5000, { cashCents: -10000, creditCents: 5000 })).toEqual({ creditCents: 5000, cashCents: 0, shortCents: 10000 });
    expect(splitPayment(0, { cashCents: -500, creditCents: 0 }).shortCents).toBe(0);
  });

  it('charges a cell its delivered impressions at its CPM, never more than its budget', () => {
    expect(boughtImpressions(20000, 2400)).toBe(8333);
    expect(cellSpendCents(20000, 2400, 0)).toBe(0);
    expect(cellSpendCents(20000, 2400, 1)).toBe(2);        // 2.4 cents, rounded down
    expect(cellSpendCents(20000, 2400, 5000)).toBe(12000);
    expect(cellSpendCents(20000, 2400, 8333)).toBe(19999);
    // Impressions counted after the budget is spent are not charged.
    expect(cellSpendCents(20000, 2400, 8334)).toBe(20000);
    expect(cellSpendCents(20000, 2400, 4_000_000_000)).toBe(20000);
    // A cell without a price (an order from before CPM) is never charged and buys nothing.
    expect([cellSpendCents(20000, 0, 5000), boughtImpressions(20000, 0), cellSpendCents(0, 2400, 5000), cellSpendCents(20000, 2400, Number.NaN)]).toEqual([0, 0, 0, 0]);
  });

  it('closes a hold: credit is spent first and the rest goes back, never more than was held', () => {
    const held = { creditCents: 35000, cashCents: 25000 };
    expect(settleHold(held, 0)).toEqual({ spentCents: 0, creditUsedCents: 0, cashUsedCents: 0, creditBackCents: 35000, cashBackCents: 25000 });
    expect(settleHold(held, 12000)).toEqual({ spentCents: 12000, creditUsedCents: 12000, cashUsedCents: 0, creditBackCents: 23000, cashBackCents: 25000 });
    expect(settleHold(held, 48000)).toEqual({ spentCents: 48000, creditUsedCents: 35000, cashUsedCents: 13000, creditBackCents: 0, cashBackCents: 12000 });
    expect(settleHold(held, 60000)).toEqual({ spentCents: 60000, creditUsedCents: 35000, cashUsedCents: 25000, creditBackCents: 0, cashBackCents: 0 });
    // Whatever the spend claims, what is charged plus what goes back is exactly what was held.
    for (const spend of [-5, 0.5, 1, 59999, 60001, 1e12]) {
      const s = settleHold(held, spend);
      expect(s.spentCents + s.creditBackCents + s.cashBackCents).toBe(60000);
      expect(Math.min(s.spentCents, s.creditBackCents, s.cashBackCents, s.creditUsedCents, s.cashUsedCents)).toBeGreaterThanOrEqual(0);
    }
    expect(() => settleHold(held, Number.NaN)).toThrow();
    expect(settleHold({ creditCents: 0, cashCents: 7000 }, 100)).toMatchObject({ creditUsedCents: 0, cashUsedCents: 100, cashBackCents: 6900 });
  });

  it('reads the pace: on track within 15% of planned × the elapsed share of the flight', () => {
    const pace = (delivered: number, elapsedShare: number, over: object = {}) => paceOf({ plannedImpressions: 10000, delivered, elapsedShare, started: true, finished: false, ...over });
    expect(pace(5000, 0.5)).toEqual({ expectedByNow: 5000, delivered: 5000, state: 'on_track' });
    expect([pace(5750, 0.5).state, pace(5751, 0.5).state, pace(4250, 0.5).state, pace(4249, 0.5).state]).toEqual(['on_track', 'ahead', 'on_track', 'behind']);
    expect(pace(0, 0.5, { started: false })).toEqual({ expectedByNow: 0, delivered: 0, state: 'not_started' });
    expect(pace(9000, 0.7, { finished: true })).toEqual({ expectedByNow: 10000, delivered: 9000, state: 'finished' });
    expect(pace(0, 7).expectedByNow).toBe(10000);
  });
});
