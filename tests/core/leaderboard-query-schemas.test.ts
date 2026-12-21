import { describe, expect, it } from 'vitest';
import { auctionLeaderboardQuerySchema } from '../../src/modules/auction/auction-leaderboard.schemas.js';
import { footballGridLeaderboardQuerySchema } from '../../src/modules/football-grid/football-grid-leaderboard.schemas.js';
import { rankedLeaderboardQuerySchema } from '../../src/modules/ranked/ranked.schemas.js';

const schemas = [
  ['Ranked', rankedLeaderboardQuerySchema, true, ['10001', '-1']],
  ['Auction', auctionLeaderboardQuerySchema, false, ['10001']],
  ['Tic Tac Toe', footballGridLeaderboardQuerySchema, false, ['10001']],
] as const;

describe.each(schemas)('%s leaderboard pagination', (_name, schema, acceptsRange, rejectedOffsets) => {
  if (acceptsRange) {
    it('accepts the supported offset range', () => {
      expect(schema.parse({ offset: '0' }).offset).toBe(0);
      expect(schema.parse({ offset: '10000' }).offset).toBe(10_000);
    });
  }

  it.each(rejectedOffsets)
    ('rejects unsafe, deep, negative or fractional offsets: %s', (offset) => {
      expect(schema.safeParse({ offset }).success).toBe(false);
    });
});
