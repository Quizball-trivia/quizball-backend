import { fallbackInventory } from '../../src/modules/ads/ads.inventory.js';
import type { Market, Placement, RateCard } from '../../src/modules/ads/ads.types.js';

/** The seeded rate card of the ads migrations (CPM), with the built-in inventory. */
export const MARKETS: Market[] = [
  ['tr', 'TR', 'Türkiye', 1], ['br', 'BR', 'Brazil', 2], ['gb', 'GB', 'United Kingdom', 0], ['es', 'ES', 'Spain', 0],
  ['ar', 'AR', 'Argentina', 2], ['us', 'US', 'United States', 0], ['in', 'IN', 'India', 2], ['ge', 'GE', 'Georgia', 1],
  ['de', 'DE', 'Germany', 0], ['row', null, 'Every other country', 2],
].map(([code, iso, name, tier], i) => ({ code, iso, name, tier, enabled: true, sort: (i + 1) * 10 }) as Market);

export const PLACEMENTS: Placement[] = ([
  ['boards', 'Stadium boards', 'board', 'self', 'board', 1, [3200, 2400, 1400], 2.9],
  ['queue', 'Matchmaking screen', 'card', 'self', 'queue', 1, [1400, 1000, 600], 2.6],
  ['result', 'Full-time card', 'card', 'self', 'result', 0.5, [1200, 900, 500], 3.2],
  ['daily', 'Daily game partner', 'card', 'self', 'daily', 0.34, [2200, 1600, 900], 3.4],
  ['home', 'Home billboard', 'card', 'self', 'home', 0.25, [1000, 700, 400], 4.5],
  ['tifo', 'Kick-off tifo', 'custom', 'assist', 'kickoff', 1, [4400, 3200, 1800], 2.4],
] as const).map(([id, name, kind, mode, base, coverage, rates, freq], i) => ({
  id, name, kind, mode, base, coverage, rates: [...rates], freq, enabled: true, sort: (i + 1) * 10,
}));

export function rateCard(): RateCard {
  return {
    markets: MARKETS.map((m) => ({ ...m })),
    placements: PLACEMENTS.map((p) => ({ ...p, rates: [...p.rates] })),
    settings: {
      loop: { slots: 8, seconds: 6, sponsorSlots: 6 },
      pricing: { minBudgetCents: 5000, maxBudgetCents: 5000000, minDays: 3, maxDays: 56, leadDays: 2, horizonDays: 90 },
      pacing: { headroom: 1.15, sellableShare: 0.85, minChance: 0.02 },
      credits: { pilotDefaultCents: 10000, matchCapCents: 25000, validDays: 30 },
      estimate: { low: 0.8, high: 1.15, inViewRate: 0.93 },
      blockedIndustries: ['betting', 'alcohol', 'crypto'],
    },
    inventory: fallbackInventory(),
  };
}
