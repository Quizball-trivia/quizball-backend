import { describe, expect, it, vi } from 'vitest';
import { createInitialAuctionMatch } from '../../src/modules/auction/auction-engine.js';
import { toPublicAuctionMatchState } from '../../src/modules/auction/auction-match-state.js';
import { createAuction2Match } from '../../src/modules/auction/v2/auction2.engine.js';
import { toPublicAuction2MatchState } from '../../src/modules/auction/v2/auction2.public.js';
import { dressAuctionBots } from '../../src/realtime/services/auction-card-balls.js';

vi.mock('../../src/modules/store/game-items.js', () => ({ isSeason3ItemsEnabled: () => true }));
vi.mock('../../src/modules/badges/badges.flair.js', () => ({ flairForMatch: vi.fn(), portraitBalls: vi.fn(async () => new Map([['bot-1', 'winter']])) }));

describe('Auction card balls', () => {
  const bot = { userId: 'bot-1', displayName: 'Rival', avatarUrl: null };
  const human = { userId: 'user-1', displayName: 'One', ballId: 'leather' };

  it('keeps anonymous practice cards on Classic', async () => {
    expect(await dressAuctionBots([bot], true)).toEqual([bot]);
  });

  it('persists the same public ball field on both kinds of seat in both engines', async () => {
    const bots = await dressAuctionBots([bot], false);
    const legacy = createInitialAuctionMatch({
      humanUserId: human.userId, humanDisplayName: human.displayName, humanPlayers: [human], bots,
    });
    const current = createAuction2Match({ humans: [human], bots });
    for (const seats of [toPublicAuctionMatchState(legacy).seats, toPublicAuction2MatchState(current).seats]) {
      expect(seats.map((s) => s.ballId).slice(0, 3)).toEqual(['leather', 'winter', undefined]);
      expect(seats[1]).not.toHaveProperty('isBot');
    }
    expect(bot).not.toHaveProperty('ballId');
  });

  it('a made-up seat owns nothing, so it plays the free ball', async () => {
    const madeUp = { displayName: 'Stand-in', avatarUrl: null };
    expect(await dressAuctionBots([madeUp], false)).toEqual([madeUp]);
  });
});
