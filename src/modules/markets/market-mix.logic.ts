/**
 * What a market is shown more or less of (set in HQ, table market_mix). Pure functions; the rows are read by
 * market-mix.service.ts.
 */

export const MIX_LEVELS = ['never', 'less', 'normal', 'more', 'most'] as const;
export type MixLevel = (typeof MIX_LEVELS)[number];

/** How much more likely than a normal one something is to be offered. */
export const MIX_WEIGHTS: Record<MixLevel, number> = { never: 0, less: 1 / 3, normal: 1, more: 3, most: 8 };

/** Players whose country belongs to no market. */
export const OTHER_MARKET = 'other';

export interface MixRow { market: string; scope: string; key: string; level: string }

export type WeightOf = (key: string) => number;
export const EVEN: WeightOf = () => 1;

/**
 * The weight of a key for these players: the average of each one's own level, so in a match between two countries both
 * count the same. Nobody known = even.
 */
export function weightsFor(rows: readonly MixRow[], scope: 'category' | 'tag', players: ReadonlyArray<string | null>): WeightOf {
  if (players.length === 0) return EVEN;
  const levels = new Map(rows.filter((r) => r.scope === scope && r.level in MIX_WEIGHTS).map((r) => [`${r.market}|${r.key}`, MIX_WEIGHTS[r.level as MixLevel]]));
  if (levels.size === 0) return EVEN;
  const markets = players.map((m) => m ?? OTHER_MARKET);
  return (key) => markets.reduce((sum, m) => sum + (levels.get(`${m}|${key}`) ?? 1), 0) / markets.length;
}

/**
 * A random order in which heavier items tend to come first (Efraimidis–Spirakis: taking the first n is weighted
 * sampling without replacement; equal weights are a plain shuffle). Items of weight 0 come last, in random order: they
 * are used only when nothing else is left.
 */
export function weightedOrder<T>(items: readonly T[], weightOf: (item: T) => number, random: () => number): T[] {
  return items
    .map((item) => {
      const weight = weightOf(item);
      // log(u)/w keeps the order of u^(1/w) without rounding tiny values to 0; 1 - random() is in (0, 1].
      return { item, last: !(weight > 0), key: Math.log(1 - random()) / (weight > 0 ? weight : 1) };
    })
    .sort((a, b) => Number(a.last) - Number(b.last) || b.key - a.key)
    .map((entry) => entry.item);
}

/**
 * How likely each item is to be among the first `count` of weightedOrder (0–1), for showing the effect of a setting
 * before anybody plays with it. The usual approximation: 1 - e^(-w·t), with t chosen so the chances add up to `count`.
 */
export function chancesOf(weights: readonly number[], count: number): number[] {
  const open = weights.filter((w) => w > 0).length;
  if (count >= open) {
    const left = weights.length > open ? Math.min(1, (count - open) / (weights.length - open)) : 0;
    return weights.map((w) => (w > 0 ? 1 : left));
  }
  let low = 0;
  let high = 1;
  const total = (t: number) => weights.reduce((sum, w) => sum + (w > 0 ? 1 - Math.exp(-w * t) : 0), 0);
  while (total(high) < count) high *= 2;
  for (let i = 0; i < 60; i++) {
    const mid = (low + high) / 2;
    if (total(mid) < count) low = mid;
    else high = mid;
  }
  return weights.map((w) => (w > 0 ? 1 - Math.exp(-w * high) : 0));
}
