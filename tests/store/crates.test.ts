import { describe, expect, it } from 'vitest';
import { CRATES, CRATE_RARITIES, crateAvailable, crateContents, crateContentsHash, crateCountryCheck, drawPrize, itemChance, toCrateProduct, type CrateDef, type CrateProduct, type CrateRarity } from '../../src/modules/store/crates.js';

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
      expect(new Set(c.items.map((i) => i.slug)).size).toBe(c.items.length);
    }
    const products = new Map(kickoff.items.map((i) => [i.slug, item(i.slug, i.rarity)]));
    const pool = crateContents(kickoff, products);
    expect(pool && CRATE_RARITIES.map((r) => pool[r].length)).toEqual([6, 3, 2, 1]);
    expect(crateAvailable(kickoff, pool)).toBe(true);
    products.delete(kickoff.items[0]!.slug);
    expect(crateContents(kickoff, products)).toBeNull();
  });

  it('a product whose own rarity disagrees with its declared tier turns the crate off', () => {
    const products = new Map(kickoff.items.map((i) => [i.slug, item(i.slug, i.rarity)]));
    const legendary = kickoff.items.find((i) => i.rarity === 'legendary')!;
    products.set(legendary.slug, item(legendary.slug, 'epic'));
    expect(crateContents(kickoff, products)).toBeNull();
  });

  it('every crate declares items only in tiers it gives odds to, and every promised tier has items', () => {
    for (const c of CRATES) {
      for (const r of CRATE_RARITIES) expect(c.items.some((i) => i.rarity === r)).toBe(c.odds[r] > 0);
    }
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

/**
 * Each published crate version, pinned to what it promises. Changing a crate's price, odds, duplicate coins or items
 * (or their tiers) without bumping its version fails here: bump the version and ADD a pin (never edit an old one).
 */
const PINNED: Record<string, string> = {
  'kickoff@2': '3a542aaaae3df0011d3825ac7353569cedde2bb191b4f4b1f149acaf73fd6474',
  'derby@2': 'e09649c7368c1ba324cd4f2693ebcbd893c0e30329d915ab4846019a699b4ff0',
  'final@2': '771420a56f1173b7cdba76acb34cc29e42b2e7989df35b93d608cd99b535000b',
};

describe('crate versions', () => {
  it('each crate version is pinned to its contents hash', () => {
    for (const c of CRATES) expect({ crate: `${c.id}@${c.version}`, hash: crateContentsHash(c) }).toEqual({ crate: `${c.id}@${c.version}`, hash: PINNED[`${c.id}@${c.version}`] });
  });

  it('the hash covers price, odds, duplicate coins, items and their tiers', () => {
    const base = crateContentsHash(kickoff);
    const variants: CrateDef[] = [
      { ...kickoff, price: kickoff.price + 1 },
      { ...kickoff, duplicateCoins: kickoff.duplicateCoins + 1 },
      { ...kickoff, odds: { ...kickoff.odds, common: 79.5, legendary: 1 } },
      { ...kickoff, items: kickoff.items.slice(1) },
      { ...kickoff, items: kickoff.items.map((i, n) => (n === 0 ? { ...i, rarity: 'rare' as const } : i)) },
      { ...kickoff, items: [...kickoff.items].reverse() },
    ];
    for (const v of variants) expect(crateContentsHash(v)).not.toBe(base);
    expect(crateContentsHash({ ...kickoff, name: { en: 'Renamed' } })).toBe(base);
  });
});

describe('crate country rule', () => {
  it('blocks when the account OR the request country is blocked', () => {
    expect(crateCountryCheck('BE', 'GE')).toBe('blocked');
    expect(crateCountryCheck('GE', 'NL')).toBe('blocked');
    expect(crateCountryCheck('nl', null)).toBe('blocked');
    expect(crateCountryCheck(null, 'BE')).toBe('blocked');
  });

  it('allows one known, unblocked country; refuses when neither is known', () => {
    expect(crateCountryCheck('GE', null)).toBe('ok');
    expect(crateCountryCheck(null, 'US')).toBe('ok');
    expect(crateCountryCheck('GE', 'US')).toBe('ok');
    expect(crateCountryCheck(null, null)).toBe('unknown');
    expect(crateCountryCheck('  ', 'XX')).toBe('unknown');
  });
});

/** mulberry32: a small seeded PRNG, so the statistical test is reproducible. */
function seeded(seed: number): (max: number) => number {
  let a = seed >>> 0;
  return (max: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * max);
  };
}

describe('crate draw over the real definitions (seeded, 200k draws each)', () => {
  const N = 200_000;
  for (const crate of CRATES) {
    it(`${crate.id}: each tier within 5 sigma of its odds, each item within its tier evenly, a 0% tier never drops`, () => {
      const products = new Map(crate.items.map((i) => [i.slug, item(i.slug, i.rarity)]));
      const pool = crateContents(crate, products)!;
      expect(crateAvailable(crate, pool)).toBe(true);
      const rand = seeded(0xc0ffee ^ crate.version);
      const tiers: Record<CrateRarity, number> = { common: 0, rare: 0, epic: 0, legendary: 0 };
      const perItem = new Map<string, number>();
      for (let n = 0; n < N; n++) {
        const { prize } = drawPrize(crate, pool, rand);
        tiers[prize.rarity]++;
        perItem.set(prize.slug, (perItem.get(prize.slug) ?? 0) + 1);
      }
      for (const r of CRATE_RARITIES) {
        const p = crate.odds[r] / 100;
        if (p === 0) {
          expect(tiers[r]).toBe(0);
          continue;
        }
        const sd = Math.sqrt(N * p * (1 - p));
        expect(Math.abs(tiers[r] - N * p)).toBeLessThan(5 * sd);
        const share = tiers[r] / pool[r].length;
        for (const prod of pool[r]) {
          const got = perItem.get(prod.slug) ?? 0;
          expect(Math.abs(got - share)).toBeLessThan(5 * Math.sqrt(share) + 1);
        }
      }
    });
  }
});
