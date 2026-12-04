import { describe, expect, it } from 'vitest';
import { CRATES, CRATE_RARITIES, crateAvailable, crateContents, drawPrize, itemChance, toCrateProduct, type CrateProduct, type CrateRarity } from '../../src/modules/store/crates.js';

const item = (slug: string, rarity: CrateRarity): CrateProduct => ({ id: slug, slug, type: 'cosmetic', name: { en: slug }, price: 1500, rarity, slot: 'ball', part: 'ball', itemId: slug });
const fullPool = (): Record<CrateRarity, CrateProduct[]> => ({
  common: [item('c1', 'common'), item('c2', 'common')],
  rare: [item('r1', 'rare')],
  epic: [item('e1', 'epic')],
  legendary: [item('l1', 'legendary')],
});
const kickoff = CRATES.find((c) => c.id === 'kickoff')!;
const final = CRATES.find((c) => c.id === 'final')!;
/** A fake RNG: the first call returns `ticks` (out of 1,000,000), later calls pick index 0. */
const at = (ticks: number) => { let first = true; return (max: number) => (first ? ((first = false), ticks) : 0) % max; };

describe('crate odds', () => {
  it('every crate sums to exactly 100%', () => {
    for (const c of CRATES) expect(CRATE_RARITIES.reduce((s, r) => s + c.odds[r], 0)).toBeCloseTo(100, 9);
  });

  it('maps rarity boundaries exactly (Kickoff: 80 / 16 / 3.5 / 0.5)', () => {
    const pool = fullPool();
    expect(drawPrize(kickoff, pool, at(0)).prize.rarity).toBe('common');
    expect(drawPrize(kickoff, pool, at(799_999)).prize.rarity).toBe('common');
    expect(drawPrize(kickoff, pool, at(800_000)).prize.rarity).toBe('rare');
    expect(drawPrize(kickoff, pool, at(959_999)).prize.rarity).toBe('rare');
    expect(drawPrize(kickoff, pool, at(960_000)).prize.rarity).toBe('epic');
    expect(drawPrize(kickoff, pool, at(994_999)).prize.rarity).toBe('epic');
    expect(drawPrize(kickoff, pool, at(995_000)).prize.rarity).toBe('legendary');
    expect(drawPrize(kickoff, pool, at(999_999)).prize.rarity).toBe('legendary');
  });

  it('never gives a rarity with 0% (Final has no commons)', () => {
    const pool = fullPool();
    for (const t of [0, 1, 500_000, 699_999]) expect(drawPrize(final, pool, at(t)).prize.rarity).toBe('rare');
  });

  it('records the roll in [0, 1)', () => {
    expect(drawPrize(kickoff, fullPool(), at(999_999)).roll).toBeLessThan(1);
    expect(drawPrize(kickoff, fullPool(), at(0)).roll).toBe(0);
  });

  it('is unavailable when a promised rarity has no items (no silent rescaling)', () => {
    expect(crateAvailable(kickoff, { ...fullPool(), legendary: [] })).toBe(false);
    expect(crateAvailable(final, { ...fullPool(), common: [] })).toBe(true);
    // Items in a 0% tier could never drop: refuse rather than list them.
    expect(crateAvailable(final, fullPool())).toBe(false);
    expect(crateAvailable(kickoff, null)).toBe(false);
  });

  it('fixed contents: a small set per crate, no repeats, and a missing item turns the crate off', () => {
    for (const c of CRATES) {
      expect(c.items.length).toBeGreaterThanOrEqual(8);
      expect(c.items.length).toBeLessThanOrEqual(16);
      expect(new Set(c.items).size).toBe(c.items.length);
    }
    const products = new Map(kickoff.items.map((slug, i) => [slug, item(slug, i < 6 ? 'common' : i < 9 ? 'rare' : i < 11 ? 'epic' : 'legendary')]));
    const pool = crateContents(kickoff, products);
    expect(pool && CRATE_RARITIES.map((r) => pool[r].length)).toEqual([6, 3, 2, 1]);
    expect(crateAvailable(kickoff, pool)).toBe(true);
    products.delete(kickoff.items[0]!);
    expect(crateContents(kickoff, products)).toBeNull();
  });

  it('shares a rarity\'s odds equally between its items', () => {
    expect(itemChance(kickoff, fullPool(), 'common')).toBe(40);
    expect(itemChance(kickoff, fullPool(), 'legendary')).toBe(0.5);
  });
});

describe('crate contents', () => {
  const row = (over: Partial<{ type: string; metadata: Record<string, unknown>; is_active: boolean; price_cents: number }>) => ({
    id: 'p1', slug: 'p1', name: { en: 'Ball' }, type: 'cosmetic', is_active: true, price_cents: 3000,
    metadata: { game: 'profile', slot: 'ball', itemId: 'ball_x' }, ...over,
  });

  it('takes an active coin-sold store item, rarity from price', () => {
    expect(toCrateProduct(row({}))?.rarity).toBe('rare');
  });

  it('never takes earned, bundle-only, free, starter, inactive or iconic items', () => {
    expect(toCrateProduct(row({ metadata: { game: 'profile', slot: 'ball', itemId: 'b', acquire: 'earn' } }))).toBeNull();
    expect(toCrateProduct(row({ metadata: { game: 'profile', slot: 'ball', itemId: 'b', rewardOnly: true } }))).toBeNull();
    expect(toCrateProduct(row({ metadata: { game: 'profile', slot: 'ball', itemId: 'b', buyVia: 'season_set' } }))).toBeNull();
    expect(toCrateProduct(row({ price_cents: 0 }))).toBeNull();
    expect(toCrateProduct(row({ price_cents: 600 }))).toBeNull();
    expect(toCrateProduct(row({ is_active: false }))).toBeNull();
    expect(toCrateProduct(row({ metadata: { game: 'profile', slot: 'ball', itemId: 'b', rarity: 'iconic' } }))).toBeNull();
  });
});
