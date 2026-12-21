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

it('gives all three Auction 2 bots distinct premium kits without changing the human or bot ratings', async () => {
  const { dressAuctionManagers } = await import('../../src/realtime/services/auction-manager-kits.js');
  const bots = dressAuctionManagers(['A', 'B', 'C'].map(displayName => ({ displayName, avatarUrl: null, rp: 403 })));
  const state = createAuction2Match({ humans: [{ userId: 'one', displayName: 'One', ballId: 'classic' }], bots });
  const [human, ...others] = toPublicAuction2MatchState(state).seats;
  expect(human.ballId).toBe('classic');
  expect(new Set(others.map(seat => seat.ballId)).size).toBe(3);
  expect(new Set(bots.map(bot => bot.avatarCustomization.jersey)).size).toBe(3);
  others.forEach((seat, index) => {
    expect(seat.avatarCustomization).toEqual(bots[index].avatarCustomization);
    expect(seat.rp).toBe(403);
  });
});

it('keeps a roster manager in its own look; only a manager without one wears a kit', async () => {
  const { dressAuctionManagers } = await import('../../src/realtime/services/auction-manager-kits.js');
  const own = { displayName: 'Own', avatarUrl: null, userId: 'u1', ballId: 'mine', avatarCustomization: { jersey: 'jersey_x', skin: 'skin_male_white' } };
  const [kept, kitted] = dressAuctionManagers([own, { displayName: 'Plain', avatarUrl: null }]);
  expect(kept).toBe(own);
  expect((kitted.avatarCustomization as { socks?: string }).socks).toBe('socks_ever_present_s3');
});
