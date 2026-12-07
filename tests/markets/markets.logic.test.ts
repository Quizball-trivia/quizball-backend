import { describe, expect, it } from 'vitest';
import {
  canOffer,
  homeFirst,
  isHome,
  marketForCountry,
  pickForMarkets,
  type MarketDefinition,
} from '../../src/modules/markets/markets.logic.js';

const DEFINITIONS: MarketDefinition[] = [
  { code: 'ge', name: 'Georgia', countries: ['GE'] },
  { code: 'uk', name: 'United Kingdom', countries: ['GB'] },
];

const everyone = { id: 'everyone', market: null, market_only: false };
const ukHome = { id: 'uk-home', market: 'uk', market_only: false };
const geHome = { id: 'ge-home', market: 'ge', market_only: false };
const geOnly = { id: 'ge-only', market: 'ge', market_only: true };

/** A deterministic generator in [0, 1). */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

describe('marketForCountry', () => {
  it('maps a country to the market that lists it, whatever the letter case', () => {
    expect(marketForCountry(DEFINITIONS, 'GE')).toBe('ge');
    expect(marketForCountry(DEFINITIONS, ' gb ')).toBe('uk');
  });
});

describe('canOffer', () => {
  it('offers content for all markets, and home-market content, to anyone', () => {
    for (const players of [[], [null], ['ge'], ['uk', 'ge']] as Array<Array<string | null>>) {
      expect(canOffer(everyone, players)).toBe(true);
      expect(canOffer(ukHome, players)).toBe(true);
    }
  });

  it('offers market-only content only when every player is in that market', () => {
    expect(canOffer(geOnly, ['ge'])).toBe(true);
    expect(canOffer(geOnly, ['ge', 'ge'])).toBe(true);
    expect(canOffer(geOnly, ['ge', 'uk'])).toBe(false);
    expect(canOffer(geOnly, ['ge', null])).toBe(false);
    expect(canOffer(geOnly, [null])).toBe(false);
  });
});

describe('isHome', () => {
  it('is true when at least one player is in the content market', () => {
    expect(isHome(geHome, ['uk', 'ge'])).toBe(true);
    expect(isHome(geHome, ['uk', null])).toBe(false);
    expect(isHome(everyone, [null])).toBe(false);
  });
});

describe('pickForMarkets', () => {
  const pool = [
    ...Array.from({ length: 20 }, (_, i) => ({ id: `all-${i}`, market: null, market_only: false })),
    geHome,
    geOnly,
    ukHome,
  ];

  it('never draws market-only content for players outside the market', () => {
    const random = seeded(7);
    for (let round = 0; round < 300; round++) {
      const ids = pickForMarkets(pool, 3, ['uk'], random).map((row) => row.id);
      expect(ids).not.toContain('ge-only');
      const mixed = pickForMarkets(pool, 3, ['ge', 'uk'], random).map((row) => row.id);
      expect(mixed).not.toContain('ge-only');
    }
  });

  it('can draw everything the players may be offered, without repeats', () => {
    const picked = pickForMarkets(pool, 100, ['ge'], seeded(3));
    expect(picked).toHaveLength(pool.length);
    expect(new Set(picked.map((row) => row.id)).size).toBe(pool.length);
    expect(pickForMarkets(pool, 100, ['uk'], seeded(3))).toHaveLength(pool.length - 1);
  });
});

describe('homeFirst', () => {
  it('puts the home market first and keeps the order inside each group', () => {
    const rows = [everyone, ukHome, geHome, geOnly];
    expect(homeFirst(rows, 'ge').map((row) => row.id)).toEqual(['ge-home', 'ge-only', 'everyone', 'uk-home']);
    expect(homeFirst(rows, null)).toEqual(rows);
  });
});
