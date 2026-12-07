import { describe, expect, it } from 'vitest';
import {
  AUCTION2_MIN_POOL,
  auction2CategoryFiltersSchema,
  buildCategoryPool,
  categoryRatingOf,
  isPoolPlayable,
  poolShortfall,
  type Auction2CandidateRow,
} from '../../src/modules/auction/v2/auction2.categories.js';
import {
  AUCTION2_RATING_MAX,
  AUCTION2_RATING_MIN,
  ageOn,
  rateAuctionPlayer,
} from '../../src/modules/auction/v2/auction2.ratings.js';
import type { PositionGroup } from '../../src/modules/auction/auction.types.js';

const M = 1_000_000;
const NOW = new Date('2026-12-06T00:00:00Z');
const total = (input: Parameters<typeof rateAuctionPlayer>[0]) => rateAuctionPlayer(input)!.total;

describe('auction 2.0 rating formula', () => {
  it('rises with market value and stays inside the scale', () => {
    const values = [0.1, 1, 5, 20, 60, 120, 200, 400].map((value) => total({ position: 'MID', valueEur: value * M, age: 26 }));
    for (let i = 1; i < values.length; i++) expect(values[i]).toBeGreaterThanOrEqual(values[i - 1]);
    expect(values[0]).toBeGreaterThanOrEqual(AUCTION2_RATING_MIN);
    expect(values.at(-1)).toBeLessThanOrEqual(AUCTION2_RATING_MAX);
    expect(total({ position: 'MID', valueEur: 16 * M, age: 26 })).toBeGreaterThanOrEqual(76);
    expect(total({ position: 'MID', valueEur: 16 * M, age: 26 })).toBeLessThanOrEqual(80);
  });

  it('cannot rate a player without a value', () => {
    expect(rateAuctionPlayer({ position: 'FWD', valueEur: null })).toBeNull();
    expect(rateAuctionPlayer({ position: 'FWD', valueEur: 0 })).toBeNull();
  });

  it('does not write off a veteran for his age-discounted price', () => {
    const veteran = total({ position: 'DEF', valueEur: 15 * M, peakValueEur: 100 * M, age: 35 });
    const sameMoneyInPrime = total({ position: 'DEF', valueEur: 15 * M, peakValueEur: 15 * M, age: 26 });
    expect(veteran).toBeGreaterThanOrEqual(86);
    expect(veteran).toBeGreaterThan(sameMoneyInPrime + 6);
  });

  it('never lifts an old player above what he was at his peak', () => {
    const journeyman = total({ position: 'MID', valueEur: 2 * M, peakValueEur: 3 * M, age: 36 });
    expect(journeyman).toBeLessThanOrEqual(total({ position: 'MID', valueEur: 3 * M, age: 26 }));
  });

  it('counts a teenager\'s price as partly promise', () => {
    expect(total({ position: 'FWD', valueEur: 60 * M, age: 18 }))
      .toBeLessThan(total({ position: 'FWD', valueEur: 60 * M, age: 26 }));
  });

  it('reads a keeper\'s and a defender\'s price as more quality than a forward\'s', () => {
    const at = (position: PositionGroup) => total({ position, valueEur: 30 * M, age: 26 });
    expect(at('GK')).toBeGreaterThan(at('DEF'));
    expect(at('DEF')).toBeGreaterThan(at('FWD'));
  });

  it('rewards a season of goals and marks down one spent on the bench', () => {
    const base = { position: 'FWD' as const, valueEur: 40 * M, age: 26 };
    const plain = total(base);
    const prolific = total({ ...base, season: { apps: 34, minutes: 2900, goals: 28, assists: 6, cleanSheets: null } });
    const benched = total({ ...base, season: { apps: 9, minutes: 400, goals: 0, assists: 0, cleanSheets: null } });
    expect(prolific).toBeGreaterThanOrEqual(plain + 3);
    expect(prolific).toBeLessThanOrEqual(plain + 5);
    expect(benched).toBeLessThan(plain);
    expect(benched).toBeGreaterThanOrEqual(plain - 4);
  });

  it('works out an age from a birth date', () => {
    expect(ageOn('2000-12-07', NOW)).toBe(25);
    expect(ageOn('2000-12-06', NOW)).toBe(26);
    expect(ageOn(null, NOW)).toBeNull();
    expect(ageOn('not a date', NOW)).toBeNull();
  });
});

function candidate(index: number, position: PositionGroup, overrides: Partial<Auction2CandidateRow> = {}): Auction2CandidateRow {
  return {
    footballPlayerId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    name: `Player ${index}`,
    imageUrl: 'https://img/p.png',
    positionGroup: position,
    currentClub: 'Club',
    nationality: 'Georgia',
    dateOfBirth: '2000-01-01',
    currentValueEur: 20 * M,
    peakValueEur: 25 * M,
    auctionRating: null,
    season: {
      seasonStartYear: 2025, leagueName: 'serie-a', age: 26, apps: 30, goals: 5, assists: 4, minutes: 2400,
      cleanSheets: null, valueEur: 20 * M, rating: null,
    },
    ...overrides,
  };
}

describe('auction 2.0 categories', () => {
  it('uses the stored rating when there is one, the formula when there is not', () => {
    const row = candidate(1, 'MID');
    const formula = categoryRatingOf(row, 'current', NOW)!;
    expect(formula).toBeGreaterThan(70);
    expect(categoryRatingOf({ ...row, auctionRating: 91 }, 'current', NOW)).toBe(91);
    expect(categoryRatingOf({ ...row, season: { ...row.season!, rating: 64 } }, 'season', NOW)).toBe(64);
    // A stored rating for today says nothing about a past season, and the other way round.
    expect(categoryRatingOf({ ...row, auctionRating: 91 }, 'season', NOW)).not.toBe(91);
    expect(categoryRatingOf({ ...row, season: { ...row.season!, rating: 64 } }, 'current', NOW)).toBe(formula);
  });

  it('leaves out a player it cannot rate', () => {
    expect(categoryRatingOf(candidate(1, 'MID', { season: null }), 'season', NOW)).toBeNull();
    expect(categoryRatingOf(candidate(1, 'MID', { currentValueEur: null }), 'current', NOW)).toBeNull();
    const pool = buildCategoryPool([candidate(1, 'MID', { currentValueEur: null })], { kind: 'current', filters: {} }, NOW);
    expect(pool.MID).toHaveLength(0);
  });

  it('filters by league, nationality, rating and hand-picked players', () => {
    const rows = [
      candidate(1, 'FWD', { auctionRating: 90 }),
      candidate(2, 'FWD', { auctionRating: 80, nationality: 'Spain' }),
      candidate(3, 'FWD', { auctionRating: 70, season: { ...candidate(3, 'FWD').season!, leagueName: 'laliga' } }),
      candidate(4, 'FWD', { auctionRating: 60, season: null }),
    ];
    const ids = (filters: object) => buildCategoryPool(rows, { kind: 'current', filters }, NOW).FWD!.map((card) => card.name);
    expect(ids({})).toEqual(['Player 1', 'Player 2', 'Player 3', 'Player 4']);
    expect(ids({ minRating: 75 })).toEqual(['Player 1', 'Player 2']);
    expect(ids({ maxRating: 75 })).toEqual(['Player 3', 'Player 4']);
    expect(ids({ nationalities: ['Spain'] })).toEqual(['Player 2']);
    expect(ids({ leagues: ['laliga'] })).toEqual(['Player 3']);
    expect(ids({ includePlayerIds: [rows[3].footballPlayerId] })).toEqual(['Player 4']);
    expect(ids({ excludePlayerIds: [rows[0].footballPlayerId] })).toEqual(['Player 2', 'Player 3', 'Player 4']);
    // An empty hand-picked list is "nobody", not "everybody".
    expect(ids({ includePlayerIds: [] })).toEqual([]);
  });

  it('builds cards with the rating on them and no player twice', () => {
    const row = candidate(1, 'GK', { auctionRating: 88 });
    const pool = buildCategoryPool([row, row], { kind: 'current', filters: {} }, NOW, (slug) => slug.toUpperCase());
    expect(pool.GK).toHaveLength(1);
    expect(pool.GK![0]).toMatchObject({ id: row.footballPlayerId, rating: 88, positionGroup: 'GK', league: 'SERIE-A', currentClub: 'Club' });
    // A past season does not show today's club.
    const past = buildCategoryPool([row], { kind: 'season', filters: {} }, NOW);
    expect(past.GK![0].currentClub).toBeNull();
  });

  it('knows whether a category can fill four squads', () => {
    expect(AUCTION2_MIN_POOL).toEqual({ GK: 4, DEF: 16, MID: 20, FWD: 12 });
    const rows: Auction2CandidateRow[] = [];
    let index = 0;
    for (const [position, count] of Object.entries(AUCTION2_MIN_POOL) as [PositionGroup, number][]) {
      for (let i = 0; i < count; i++) rows.push(candidate(++index, position));
    }
    const full = buildCategoryPool(rows, { kind: 'current', filters: {} }, NOW);
    expect(isPoolPlayable(full)).toBe(true);
    const thin = buildCategoryPool(rows.slice(1), { kind: 'current', filters: {} }, NOW);
    expect(isPoolPlayable(thin)).toBe(false);
    expect(poolShortfall(thin)).toEqual({ GK: 1 });
  });

  it('rejects malformed filters', () => {
    expect(auction2CategoryFiltersSchema.safeParse({ minRating: 90, maxRating: 80 }).success).toBe(false);
    expect(auction2CategoryFiltersSchema.safeParse({ league: ['laliga'] }).success).toBe(false);
    expect(auction2CategoryFiltersSchema.safeParse({ leagues: ['laliga'], minRating: 80 }).success).toBe(true);
  });
});
