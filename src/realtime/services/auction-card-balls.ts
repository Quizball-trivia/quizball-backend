import { logger } from '../../core/logger.js';
import { flairForMatch, portraitBalls } from '../../modules/badges/badges.flair.js';
import type { AuctionPlayer } from '../../modules/auction/auction.types.js';
import { leaderboardClubs } from '../../modules/leaderboards/leaderboard-clubs.js';
import { usersRepo } from '../../modules/users/users.repo.js';
import { isSeason3ItemsEnabled } from '../../modules/store/game-items.js';
import type { AuctionBotSeatProfile } from './auction-bot-selection.service.js';

/** Season 3: each seat with its country, club and flair for the versus screen. Best effort: a failed read shows the plain cards. */
export async function withSeatCards(matchId: string, seats: AuctionPlayer[]): Promise<AuctionPlayer[]> {
  if (!isSeason3ItemsEnabled()) return seats;
  try {
    const ids = seats.flatMap((s) => (s.userId && !s.isGuest ? [s.userId] : []));
    const [users, flair] = await Promise.all([usersRepo.getByIds(ids), flairForMatch(matchId, ids, 800)]);
    return await Promise.all(seats.map(async (seat) => {
      const user = seat.isGuest ? undefined : users.get(seat.userId ?? '');
      if (!user) return seat;
      const own = flair?.get(user.id);
      return { ...seat, card: {
        country: user.country?.toUpperCase() ?? null,
        clubId: await leaderboardClubs.resolve(user.favorite_club).catch(() => null),
        // (No pins at a queue table, as in the other games: computer seats have none.)
        flair: own ? { ...own, pins: [] } : null,
      } };
    }));
  } catch (error) {
    logger.warn({ error, matchId }, 'Auction seat cards unavailable');
    return seats;
  }
}

// Match-only display art. Choose once before saving the seats, independently of the gameplay RNG.
// Anonymous practice seats keep the same free ball as guest players.
export async function dressAuctionBots(bots: AuctionBotSeatProfile[], anonymous: boolean): Promise<AuctionBotSeatProfile[]> {
  if (anonymous || !bots.length || !isSeason3ItemsEnabled()) return bots;
  try {
    // A roster player brings the ball it owns and equipped; a made-up seat owns nothing and plays the free one.
    const own = await portraitBalls(bots.flatMap((bot) => (bot.userId ? [bot.userId] : [])));
    return bots.map((bot) => {
      const ballId = bot.userId ? own.get(bot.userId) : undefined;
      return ballId ? { ...bot, ballId } : bot;
    });
  } catch (error) {
    logger.warn({ error }, 'Auction ball catalogue unavailable');
    return bots;
  }
}
