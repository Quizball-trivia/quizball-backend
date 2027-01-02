/**
 * CPM pricing. A campaign is a budget, a set of placements and markets, and a flight (first day to last day). It pays a
 * public price per 1,000 viewable impressions and only for the impressions that were counted.
 *
 * A cell is one placement in one market. Everything here is pure: the rate card, today's date and the impressions other
 * campaigns already plan to take are passed in. Money is integer cents.
 */
import type { Inventory, LineInput, Market, Placement, RateCard } from './ads.types.js';
import { addDays, daysBetween, overlapDays } from './ads.weeks.js';

/** Viewable-impression opportunities a week for one placement in one market. */
export function weeklyImpressions(placement: Placement, marketCode: string, inventory: Inventory): number {
  return (inventory.bases[placement.base] ?? 0) * (inventory.share[marketCode] ?? 0) * placement.coverage;
}

/** The price per 1,000 viewable impressions of a placement in a market: the placement's rate for the market's tier. */
export function cpmCentsOf(placement: Placement, market: Market): number {
  const rate = placement.rates[market.tier];
  return Number.isFinite(rate) && rate > 0 ? Math.floor(rate) : 0;
}

/** Impressions a cell budget buys at a CPM. Nothing when there is no price. */
export function boughtImpressions(budgetCents: number, cpmCents: number): number {
  return cpmCents > 0 && budgetCents > 0 ? Math.floor((budgetCents * 1000) / cpmCents) : 0;
}

/** What a cell has spent: its delivered impressions at its locked CPM, never more than its budget. */
export function cellSpendCents(budgetCents: number, cpmCents: number, deliveredImpressions: number): number {
  if (cpmCents <= 0 || budgetCents <= 0 || !(deliveredImpressions > 0)) return 0;
  return Math.min(budgetCents, Math.floor((deliveredImpressions * cpmCents) / 1000));
}

/**
 * Split a budget over cells in proportion to their weights, in whole cents that add up to the budget exactly: each
 * cell is rounded and the rounding remainder goes to the largest cell. A cell with no weight gets nothing.
 */
export function splitBudget(budgetCents: number, weights: number[]): number[] {
  const budget = Math.max(0, Math.floor(budgetCents));
  const clean = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const total = clean.reduce((a, b) => a + b, 0);
  if (total <= 0 || budget === 0) return clean.map(() => 0);
  const out = clean.map((w) => Math.round((budget * w) / total));
  let remainder = budget - out.reduce((a, b) => a + b, 0);
  // Largest first. A positive remainder all goes to the largest cell; a negative one can never push a cell below zero.
  const bySize = out.map((_, i) => i).sort((a, b) => out[b] - out[a] || a - b);
  for (const i of bySize) {
    if (remainder === 0) break;
    const change = remainder > 0 ? remainder : -Math.min(out[i], -remainder);
    out[i] += change;
    remainder -= change;
  }
  return out;
}

/** A cell another campaign holds: what it plans to deliver over its own flight. */
export interface PlannedCell { placementId: string; market: string; plannedImpressions: number; startsOn: string; endsOn: string }

/**
 * Impressions other campaigns plan to take from one placement and market during a flight: each cell counts by the
 * share of its own days that fall inside the flight.
 */
export function plannedInside(cells: PlannedCell[], placementId: string, market: string, startsOn: string, endsOn: string): number {
  let total = 0;
  for (const cell of cells) {
    if (cell.placementId !== placementId || cell.market !== market) continue;
    const days = daysBetween(cell.startsOn, cell.endsOn) + 1;
    if (days <= 0) continue;
    total += cell.plannedImpressions * (overlapDays(cell.startsOn, cell.endsOn, startsOn, endsOn) / days);
  }
  return total;
}

export const PROBLEM_CODES = ['BUDGET_TOO_LOW', 'BUDGET_TOO_HIGH', 'START_TOO_SOON', 'END_TOO_FAR', 'TOO_SHORT', 'TOO_LONG', 'NO_INVENTORY'] as const;
export type ProblemCode = (typeof PROBLEM_CODES)[number];
export interface QuoteProblem { code: ProblemCode; message: string; placementId?: string; market?: string }

export interface QuoteRow {
  placementId: string;
  market: string;
  cpmCents: number;
  /** This cell's part of the budget. */
  budgetCents: number;
  /** Impressions the cell budget pays for. */
  boughtImpressions: number;
  /** Viewable impressions the placement is expected to have in this market over the flight. */
  forecastImpressions: number;
  /** The sellable part of the forecast other campaigns have not planned to take. */
  openImpressions: number;
  /** What the cell is expected to deliver: the lower of bought and open. */
  plannedImpressions: number;
}

export interface Quote {
  rows: QuoteRow[];
  budgetCents: number;
  expectedSpendCents: number;
  /** True when less than 90% of the budget is expected to be spent: the rest would come back unspent. */
  limited: boolean;
  /** The budget at which every cell is full, in whole dollars. */
  maxUsefulBudgetCents: number;
  blendedCpmCents: number;
  days: number;
  impressions: { low: number; high: number };
  people: { low: number; high: number };
  dates: { minStart: string; maxEnd: string; minDays: number; maxDays: number };
  problems: QuoteProblem[];
}

export interface QuoteInput {
  lines: LineInput[];
  markets: string[];
  startsOn: string | null;
  endsOn: string | null;
  budgetCents: number;
}

export class QuoteInputError extends Error {}

function resolve(card: RateCard, lines: LineInput[], marketCodes: string[]) {
  const seen = new Set<string>();
  const placements = lines.map((line) => {
    const placement = card.placements.find((p) => p.id === line.placementId && p.enabled);
    if (!placement) throw new QuoteInputError(`Placement "${line.placementId}" is not available`);
    if (seen.has(placement.id)) throw new QuoteInputError(`Placement "${placement.id}" is listed twice`);
    seen.add(placement.id);
    return placement;
  });
  const markets = [...new Set(marketCodes)].map((code) => {
    const market = card.markets.find((m) => m.code === code && m.enabled);
    if (!market) throw new QuoteInputError(`Market "${code}" is not available`);
    return market;
  });
  return { placements, markets };
}

const usd = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

/**
 * The estimate for a campaign, and everything that stops it from being sent (`problems`). Bad dates or a bad budget do
 * not throw: the builder shows them next to the field. Unknown placements or markets do (QuoteInputError).
 *
 * `others` are the cells of other campaigns that hold a budget; overbooking is allowed (the unspent budget simply comes
 * back), and `limited` says when that is likely.
 */
export function quote(card: RateCard, input: QuoteInput, today: string, others: PlannedCell[] = []): Quote {
  const { placements, markets } = resolve(card, input.lines, input.markets);
  const { pricing, pacing, estimate } = card.settings;
  const budget = Math.max(0, Math.floor(input.budgetCents));
  const dates = { minStart: addDays(today, pricing.leadDays), maxEnd: addDays(today, pricing.horizonDays), minDays: pricing.minDays, maxDays: pricing.maxDays };
  const { startsOn, endsOn } = input;
  const days = startsOn && endsOn ? Math.max(0, daysBetween(startsOn, endsOn) + 1) : 0;

  const problems: QuoteProblem[] = [];
  if (budget < pricing.minBudgetCents) problems.push({ code: 'BUDGET_TOO_LOW', message: `The smallest budget is ${usd(pricing.minBudgetCents)}` });
  if (budget > pricing.maxBudgetCents) problems.push({ code: 'BUDGET_TOO_HIGH', message: `The largest budget is ${usd(pricing.maxBudgetCents)}` });
  if (startsOn && startsOn < dates.minStart) problems.push({ code: 'START_TOO_SOON', message: `The first day can be ${dates.minStart} at the earliest` });
  if (endsOn && endsOn > dates.maxEnd) problems.push({ code: 'END_TOO_FAR', message: `The last day can be ${dates.maxEnd} at the latest` });
  if (days < pricing.minDays) problems.push({ code: 'TOO_SHORT', message: `A campaign runs for at least ${pricing.minDays} days` });
  if (days > pricing.maxDays) problems.push({ code: 'TOO_LONG', message: `A campaign runs for at most ${pricing.maxDays} days` });

  const cells = placements.flatMap((placement) => markets.map((market) => {
    const cpmCents = cpmCentsOf(placement, market);
    const weekly = weeklyImpressions(placement, market.code, card.inventory);
    // No traffic, or no price: nothing can be sold here.
    const sellable = weekly > 0 && cpmCents > 0;
    if (!sellable) {
      problems.push({ code: 'NO_INVENTORY', message: `${placement.name} has no traffic to offer in ${market.name} right now`, placementId: placement.id, market: market.code });
    }
    return { placement, market, cpmCents, weekly: sellable ? weekly : 0 };
  }));
  const budgets = splitBudget(budget, cells.map((c) => c.weekly * c.cpmCents));

  let expectedSpendCents = 0;
  let planned = 0;
  let fullCents = 0;
  const peopleByMarket = new Map<string, number>();
  const rows: QuoteRow[] = cells.map((cell, i) => {
    const bought = boughtImpressions(budgets[i], cell.cpmCents);
    const forecast = ((cell.weekly * days) / 7) * estimate.inViewRate;
    const taken = startsOn && endsOn && days > 0 ? plannedInside(others, cell.placement.id, cell.market.code, startsOn, endsOn) : 0;
    const open = Math.floor(Math.max(0, forecast * pacing.sellableShare - taken));
    const plannedImpressions = Math.min(bought, open);
    expectedSpendCents += Math.floor((plannedImpressions * cell.cpmCents) / 1000);
    planned += plannedImpressions;
    fullCents += (open * cell.cpmCents) / 1000;
    peopleByMarket.set(cell.market.code, Math.max(peopleByMarket.get(cell.market.code) ?? 0, plannedImpressions / cell.placement.freq));
    return {
      placementId: cell.placement.id, market: cell.market.code, cpmCents: cell.cpmCents, budgetCents: budgets[i],
      boughtImpressions: bought, forecastImpressions: Math.round(forecast), openImpressions: open, plannedImpressions,
    };
  });

  // People reached: never more than the market's visitors; the same people come back, so each extra week adds 45% new ones.
  let people = 0;
  for (const [code, reached] of peopleByMarket) {
    const cap = (card.inventory.weekVisitors[code] ?? 0) * 0.9 * (1 + 0.45 * (days / 7 - 1));
    people += Math.min(reached, Math.max(0, cap));
  }
  return {
    rows,
    budgetCents: budget,
    expectedSpendCents,
    limited: expectedSpendCents < 0.9 * budget,
    maxUsefulBudgetCents: Math.ceil(fullCents / 100) * 100,
    blendedCpmCents: planned > 0 ? Math.round((expectedSpendCents * 1000) / planned) : 0,
    days,
    impressions: { low: Math.floor(planned * estimate.low), high: planned },
    people: { low: Math.floor(people * estimate.low), high: Math.floor(people) },
    dates,
    problems,
  };
}

/**
 * Credit pays first, then cash. `shortCents` > 0 when the two together do not cover the amount: it is the cash to add
 * before it can be paid. Cash below zero (a refunded top-up that was already spent) is a debt to clear first; ad credit
 * is a gift and cannot stand in for it, so a wallet in debt buys nothing.
 */
export function splitPayment(priceCents: number, balance: { cashCents: number; creditCents: number }): { creditCents: number; cashCents: number; shortCents: number } {
  const creditCents = Math.min(priceCents, Math.max(0, balance.creditCents));
  const rest = priceCents - creditCents;
  const cashCents = Math.min(rest, Math.max(0, balance.cashCents));
  const debtCents = priceCents > 0 ? Math.max(0, -balance.cashCents) : 0;
  return { creditCents, cashCents, shortCents: rest - cashCents + debtCents };
}

/**
 * Close a hold: the spend is taken from the held credit first, then from the held cash, and the rest goes back.
 * The spend can never be more than what was held, so what goes back is never more than what was taken.
 */
export function settleHold(held: { creditCents: number; cashCents: number }, spendCents: number) {
  // A spend that is not a number must stop the settlement, not be read as "nothing" or "everything".
  if (!Number.isFinite(spendCents)) throw new Error('Ads settlement: the spend is not a number');
  const credit = Math.max(0, held.creditCents);
  const cash = Math.max(0, held.cashCents);
  const spentCents = Math.min(credit + cash, Math.max(0, Math.floor(spendCents)));
  const creditUsedCents = Math.min(credit, spentCents);
  const cashUsedCents = spentCents - creditUsedCents;
  return { spentCents, creditUsedCents, cashUsedCents, creditBackCents: credit - creditUsedCents, cashBackCents: cash - cashUsedCents };
}

export type PaceState = 'ahead' | 'on_track' | 'behind' | 'not_started' | 'finished';

/** Delivered against what the flight should have delivered by now (planned × elapsed share); on track within ±15%. */
export function paceOf(input: { plannedImpressions: number; delivered: number; elapsedShare: number; started: boolean; finished: boolean }) {
  const share = Math.min(1, Math.max(0, input.elapsedShare));
  const expectedByNow = Math.round(input.plannedImpressions * (input.finished ? 1 : input.started ? share : 0));
  let state: PaceState;
  if (input.finished) state = 'finished';
  else if (!input.started) state = 'not_started';
  else if (input.delivered > expectedByNow * 1.15) state = 'ahead';
  else if (input.delivered < expectedByNow * 0.85) state = 'behind';
  else state = 'on_track';
  return { expectedByNow, delivered: input.delivered, state };
}
