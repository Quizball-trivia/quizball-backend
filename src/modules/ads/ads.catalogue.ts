/** The public catalogue: real traffic, the markets and placements on sale, and every price. No account needed. */
import { unitPriceCents, weeklyImpressions } from './ads.pricing.js';
import { getRateCard, refreshInventorySoon } from './ads.rate-card.js';
import type { RateCard } from './ads.types.js';

export function catalogueOf(card: RateCard) {
  const { inventory, settings } = card;
  const markets = card.markets.filter((m) => m.enabled);
  const placements = card.placements.filter((p) => p.enabled);
  const lastWeek = inventory.daily.slice(-7);
  const perDay = lastWeek.length > 0 ? Math.round(lastWeek.reduce((a, d) => a + d.visitors, 0) / lastWeek.length) : Math.round(inventory.visitors7 / 7);
  return {
    traffic: {
      asOf: inventory.asOf,
      visitors7: inventory.visitors7,
      visitors30: inventory.visitors30,
      views7: inventory.views7,
      views30: inventory.views30,
      perDay,
      viewsPerDay: Math.round(inventory.views7 / 7),
      daily: inventory.daily,
      countries: markets.map((m) => ({
        market: m.code,
        name: m.name,
        visitors30: Math.round(inventory.monthVisitors[m.code] ?? 0),
        visitors7: Math.round(inventory.weekVisitors[m.code] ?? 0),
      })),
    },
    markets: markets.map((m) => ({ code: m.code, name: m.name, tier: m.tier, weekVisitors: Math.round(inventory.weekVisitors[m.code] ?? 0) })),
    placements: placements.map((p) => ({
      id: p.id,
      name: p.name,
      kind: p.kind,
      mode: p.mode,
      capacity: p.capacity,
      unitPrices: Object.fromEntries(markets.map((m) => [m.code, unitPriceCents(p, m, card)])),
      weeklyImpressions: Object.fromEntries(markets.map((m) => [m.code, Math.round(weeklyImpressions(p, m.code, inventory))])),
    })),
    loop: settings.loop,
    shares: settings.shares,
    pricing: settings.pricing,
    credits: settings.credits,
    estimate: settings.estimate,
  };
}

export const adsCatalogue = {
  async get() {
    refreshInventorySoon();
    return catalogueOf(await getRateCard());
  },
};
