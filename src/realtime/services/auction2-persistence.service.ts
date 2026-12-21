import { trackAuctionMatchCompleted } from '../../core/analytics/game-events.js';
import { logger } from '../../core/logger.js';
import { isTeamComplete } from '../../modules/auction/auction-rules.js';
import { toPublicAuction2MatchState } from '../../modules/auction/v2/auction2.public.js';
import type { Auction2MatchState } from '../../modules/auction/v2/auction2.types.js';
import { matchesRepo } from '../../modules/matches/matches.repo.js';
import { matchesService } from '../../modules/matches/matches.service.js';
import { isRewardsEnabled, recordFinishOrQueue } from '../../modules/rewards/rewards.service.js';
import { usersRepo } from '../../modules/users/users.repo.js';
import { auctionCoinsForPlacement } from './auction-persistence.service.js';

/**
 * Auction Points by final rank: champion, beaten finalist, third, fourth.
 * Never negative — a bad auction costs nothing.
 */
export const AUCTION2_POINTS_BY_RANK: Readonly<Record<number, number>> = { 1: 50, 2: 30, 3: 15, 4: 5 };

export interface Auction2MatchRewards {
  persisted: boolean;
  coinsByUserId: Record<string, number>;
  /** Undefined when the match awards no Auction Points at all (friendly table). */
  apByUserId?: Record<string, number>;
}

const NOTHING: Auction2MatchRewards = Object.freeze({ persisted: false, coinsByUserId: {} });

/**
 * Writes a finished Auction 2.0 match to `matches` / `match_players` (so it
 * shows in Recent Matches and stats like every other mode) and pays the humans
 * who stayed to the end. Same once-only guard as the legacy mode: everything
 * hangs off "the match row was newly created".
 */
export async function persistFinishedAuction2Match(state: Auction2MatchState): Promise<Auction2MatchRewards> {
  if (state.phase !== 'finished' || !state.rankings || !state.tournament) return NOTHING;
  const origin = state.origin ?? 'queue';
  try {
    const summary = toPublicAuction2MatchState(state);
    const created = await matchesRepo.createAuctionMatch({
      id: state.matchId,
      statePayload: {
        auctionVersion: 2,
        // Queue, a friends' lobby or practice: the game page's record files a lobby match under Friends.
        origin,
        category: summary.category,
        seats: summary.seats,
        tournament: summary.tournament,
        rankings: summary.rankings,
      },
    });
    if (!created) return NOTHING;

    const seatById = new Map(state.seats.map((seat) => [seat.seatId, seat]));
    const rows = await Promise.all(state.rankings.map(async (ranking, index) => {
      const seat = seatById.get(ranking.seatId);
      let userId = ranking.userId ?? null;
      // An ephemeral bot has no account: mint the throwaway AI user the other modes use.
      if (!userId) {
        const aiUser = await usersRepo.create({
          nickname: ranking.displayName || `AI ${index + 1}`,
          avatarUrl: seat?.avatarUrl ?? null,
          isAi: true,
          aiKind: 'auction',
        });
        userId = aiUser.id;
      }
      return { userId, seatNumber: index + 1, ranking, seat };
    }));

    // Who walked out shares the places below everyone who stayed (all walked out: last), as their Elo counts it.
    const stayed = rows.filter((row) => !row.ranking.forfeited).length;
    const placeOf = (r: { rank: number; forfeited: boolean }) => (r.forfeited ? (stayed === 0 ? rows.length : stayed + 1) : r.rank);
    await matchesRepo.insertAuctionMatchPlayers(state.matchId, rows.map((row) => ({
      userId: row.userId,
      seat: row.seatNumber,
      // The mode's score is the league: points, with the squad's overall as a readable decimal-free tiebreak.
      totalPoints: row.ranking.points,
      placement: placeOf(row.ranking),
    })));
    // A table every player walked out of (a rated one plays on to its end) has no winner: all of them lost.
    const winner = rows.find((row) => row.ranking.rank === 1 && !row.ranking.forfeited);
    await matchesService.completeMatch(state.matchId, winner?.userId ?? null, undefined, winner ? {} : { allLost: true });

    const coinsByUserId: Record<string, number> = {};
    const apByUserId: Record<string, number> | undefined = origin === 'queue' ? {} : undefined;
    for (const row of rows) {
      // Bots never earn coins or points and never appear in either map.
      if (row.ranking.isBot) continue;
      if (row.seat?.isGuest || row.ranking.forfeited) {
        coinsByUserId[row.userId] = 0;
        if (apByUserId) apByUserId[row.userId] = 0;
        continue;
      }
      // Season 3 rewards on: a member's finished queue match is paid by the rewards (the flat ranked amount inside the
      // day's ranked allowance) and a friend room pays nothing. Off: the placement amounts.
      let coins = 0;
      if (isRewardsEnabled()) {
        if (origin === 'queue') {
          const counted = await recordFinishOrQueue({
            userId: row.userId, source: 'auction', ref: state.matchId, game: 'auction', kind: 'game',
            // The match's own end, so a persistence that runs past UTC midnight uses the day it was played on.
            finishedAt: Number.isFinite(Date.parse(String(state.updatedAt))) ? new Date(state.updatedAt) : new Date(), good: row.ranking.rank === 1,
          }).catch((error) => { logger.warn({ err: error, matchId: state.matchId }, 'Auction finish could not be counted for rewards'); return null; });
          coins = counted?.coins ?? 0;
        } else {
          // A friend room pays nothing; recorded as such for a replayed result (see auction-persistence).
          await recordFinishOrQueue({
            userId: row.userId, source: 'auction', ref: state.matchId, game: 'auction', kind: 'game',
            finishedAt: Number.isFinite(Date.parse(String(state.updatedAt))) ? new Date(state.updatedAt) : new Date(), good: false,
            played: false, reason: 'friend_room',
          }).catch((error) => logger.warn({ err: error, matchId: state.matchId }, 'Auction friend-room finish could not be recorded'));
        }
      } else {
        coins = auctionCoinsForPlacement(row.ranking.rank);
        await matchesRepo.addCoins(row.userId, coins);
      }
      coinsByUserId[row.userId] = coins;
      if (!apByUserId) continue;
      const points = AUCTION2_POINTS_BY_RANK[row.ranking.rank] ?? 0;
      apByUserId[row.userId] = points;
      if (points > 0) await matchesRepo.addAuctionPoints(row.userId, points);
    }

    try {
      const humans = rows.filter((row) => !row.ranking.isBot);
      for (const row of humans) {
        trackAuctionMatchCompleted({
          userId: row.userId,
          matchId: state.matchId,
          origin,
          placement: row.ranking.rank,
          seatCount: rows.length,
          humanCount: humans.length,
          botCount: rows.length - humans.length,
          // Legacy scoring fields have no meaning here: the league decides the rank.
          profit: Number.NaN,
          adjustedProfit: Number.NaN,
          chemistry: Number.NaN,
          totalTrueValue: Number.NaN,
          budgetRemaining: row.ranking.budgetRemaining,
          squadComplete: row.seat ? isTeamComplete(row.seat.team) : false,
          forfeited: row.ranking.forfeited,
          roundsPlayed: state.completedLots.length,
          coinsEarned: coinsByUserId[row.userId] ?? 0,
          auctionPointsEarned: apByUserId ? (apByUserId[row.userId] ?? 0) : null,
          startedAt: state.createdAt,
          endedAt: state.updatedAt,
        });
      }
    } catch (error) {
      logger.warn({ error, matchId: state.matchId }, 'Failed to emit auction 2.0 match analytics');
    }

    logger.info({ matchId: state.matchId, origin, coinsByUserId, apByUserId }, 'Persisted finished auction 2.0 match');
    return { persisted: true, coinsByUserId, apByUserId };
  } catch (error) {
    // The match is over for the players either way; never let a write failure break the finish.
    logger.error({ error, matchId: state.matchId }, 'Failed to persist auction 2.0 match');
    return NOTHING;
  }
}
