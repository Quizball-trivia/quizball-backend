import { trackAuctionMatchCompleted } from '../../core/analytics/game-events.js';
import { logger } from '../../core/logger.js';
import { isTeamComplete } from '../../modules/auction/auction-rules.js';
import { toPublicAuction2MatchState } from '../../modules/auction/v2/auction2.public.js';
import { auction2StateStore } from '../../modules/auction/v2/auction2-state.store.js';
import type { Auction2MatchState } from '../../modules/auction/v2/auction2.types.js';
import { auction2RecordService } from '../../modules/auction/v2/auction2.record.js';
import { matchPlayersRepo } from '../../modules/matches/match-players.repo.js';
import { matchesRepo } from '../../modules/matches/matches.repo.js';
import { matchesService } from '../../modules/matches/matches.service.js';
import { finishCoinsByUser, isRewardsEnabled, recordFinishSafely, usersStillQueued } from '../../modules/rewards/rewards.service.js';
import { usersRepo } from '../../modules/users/users.repo.js';
import { acquireLock, releaseLock, startLockHeartbeat } from '../locks.js';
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
  /** Paid by the rewards queue a little later: their coins above are not the last word. */
  waitingUserIds?: string[];
  /** Paid by a server that did not write down what: nobody can say the amounts. */
  unrecorded?: true;
}

const NOTHING: Auction2MatchRewards = Object.freeze({ persisted: false, coinsByUserId: {} });
const SAVE_LOCK_MS = 15_000;

/** `byRewards`: the coins are the Season 3 rewards' own, whose receipts have the last word. */
type Payout = Pick<Auction2MatchRewards, 'coinsByUserId' | 'apByUserId' | 'waitingUserIds'> & { byRewards?: boolean };
type SavedPayload = { rewardsPaid?: boolean; payout?: Payout } | null | undefined;

/** What a saved table paid; null while it has not (or was never saved). */
export async function loadAuction2Payout(matchId: string): Promise<Auction2MatchRewards | null> {
  const match = await matchesRepo.getMatch(matchId);
  if (!match) return null;
  const { rewardsPaid, payout } = (match.state_payload as SavedPayload) ?? {};
  if (payout) return paidOut(matchId, payout);
  return rewardsPaid === false ? null : { persisted: true, coinsByUserId: {}, unrecorded: true };
}

/** A reward that had to wait in the queue was not in the payout when it was saved: read what it came to. */
async function paidOut(matchId: string, { byRewards, waitingUserIds, ...payout }: Payout): Promise<Auction2MatchRewards> {
  // Before the amounts: one paid between the two reads is then only shown a moment late, never as 0.
  const waiting = await usersStillQueued('auction', matchId, waitingUserIds ?? []);
  const later = byRewards ? await finishCoinsByUser('auction', matchId, Object.keys(payout.coinsByUserId)) : {};
  return { persisted: true, ...payout, coinsByUserId: { ...payout.coinsByUserId, ...later }, ...(waiting.length > 0 ? { waitingUserIds: waiting } : {}) };
}

/**
 * Writes a finished Auction 2.0 match to `matches` / `match_players` (so it
 * shows in Recent Matches and stats like every other mode) and pays the humans
 * who stayed to the end. The match appears already completed, in one transaction; the pay is a second one that flips
 * `rewardsPaid`. A save cut short between them (or before) stays in the unsaved list and the next attempt carries on.
 * Null: another server is saving it right now, and will announce it.
 * `ranked`: its Elo is written too. Until then it stays listed, and its state is kept.
 */
export async function persistFinishedAuction2Match(state: Auction2MatchState, ranked = true): Promise<Auction2MatchRewards | null> {
  if (state.phase !== 'finished' || !state.rankings || !state.tournament) return NOTHING;
  const lockKey = `lock:auction2:save:${state.matchId}`;
  try {
    const lock = await acquireLock(lockKey, SAVE_LOCK_MS);
    if (!lock.acquired || !lock.token) return null;
    const heartbeat = startLockHeartbeat(lockKey, lock.token, SAVE_LOCK_MS);
    let rewards: Auction2MatchRewards;
    try {
      rewards = await saveAndPay(state, state.rankings);
    } finally {
      heartbeat.stop();
      await releaseLock(lockKey, lock.token).catch(() => false);
    }
    if (ranked) await auction2StateStore.markSaved(state.matchId).catch((error) => {
      logger.warn({ error, matchId: state.matchId }, 'Saved auction 2.0 match is still listed as unsaved');
    });
    return rewards;
  } catch (error) {
    // The match is over for the players either way; never let a write failure break the finish. The sweep tries again.
    logger.error({ error, matchId: state.matchId }, 'Failed to persist auction 2.0 match');
    return NOTHING;
  }
}

const endedAt = (state: Auction2MatchState) => (Number.isFinite(Date.parse(String(state.updatedAt))) ? new Date(state.updatedAt) : new Date());

async function saveAndPay(state: Auction2MatchState, rankings: NonNullable<Auction2MatchState['rankings']>): Promise<Auction2MatchRewards> {
  const origin = state.origin ?? 'queue';
  const summary = toPublicAuction2MatchState(state);
  const earlier = await matchesRepo.getMatch(state.matchId);
  if (earlier) {
    const { rewardsPaid, payout } = (earlier.state_payload as SavedPayload) ?? {};
    if (payout) return paidOut(state.matchId, payout);
    if (rewardsPaid !== false) return NOTHING;
  }
  // Already recorded by an attempt that did not get to the pay: its bot accounts keep their seats.
  const seated = new Map(earlier ? (await matchPlayersRepo.listMatchPlayers(state.matchId)).map((row) => [row.seat, row.user_id] as const) : []);

  const seatById = new Map(state.seats.map((seat) => [seat.seatId, seat]));
  const rows = await Promise.all(rankings.map(async (ranking, index) => {
    const seat = seatById.get(ranking.seatId);
    let userId = ranking.userId ?? seated.get(index + 1) ?? null;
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
  // A table every player walked out of (a rated one plays on to its end) has no winner: all of them lost.
  const winner = rows.find((row) => row.ranking.rank === 1 && !row.ranking.forfeited);
  if (!earlier) await matchesService.completeMatch(state.matchId, winner?.userId ?? null, endedAt(state), {
    ...(winner ? {} : { allLost: true }),
    prepare: async (tx) => {
      await matchesRepo.createAuctionMatch({
        id: state.matchId,
        startedAt: endedAt(state),
        statePayload: {
          auctionVersion: 2,
          // Queue, a friends' lobby or practice: the game page's record files a lobby match under Friends.
          origin,
          category: summary.category,
          seats: summary.seats,
          tournament: summary.tournament,
          rankings: summary.rankings,
          rewardsPaid: false,
        },
      }, tx);
      await matchesRepo.insertAuctionMatchPlayers(state.matchId, rows.map((row) => ({
        userId: row.userId,
        seat: row.seatNumber,
        // The mode's score is the league: points, with the squad's overall as a readable decimal-free tiebreak.
        totalPoints: row.ranking.points,
        placement: placeOf(row.ranking),
      })), tx);
    },
  });

  if (origin === 'queue') await auction2RecordService.forget(rows.filter((row) => !row.ranking.isBot).map((row) => row.userId));

  const waitingUserIds: string[] = [];
  const payout = await matchesRepo.payAuctionRewardsOnce(state.matchId, async (tx): Promise<Payout> => {
    const coinsByUserId: Record<string, number> = {};
    const apByUserId: Record<string, number> | undefined = origin === 'queue' ? {} : undefined;
    // Bots never earn coins or points and never appear in either map. One order for everyone, so two tables sharing
    // players cannot deadlock.
    for (const row of rows.filter((r) => !r.ranking.isBot).sort((a, b) => (a.userId < b.userId ? -1 : 1))) {
      if (row.seat?.isGuest || row.ranking.forfeited) {
        coinsByUserId[row.userId] = 0;
        if (apByUserId) apByUserId[row.userId] = 0;
        continue;
      }
      // Season 3 rewards on: a member's finished queue match is paid by the rewards (the flat ranked amount inside the
      // day's ranked allowance) and a friend room pays nothing (recorded as such for a replayed result, see
      // auction-persistence). Off: the placement amounts.
      let coins = 0;
      if (isRewardsEnabled()) {
        const counted = await recordFinishSafely(tx, {
          userId: row.userId, source: 'auction', ref: state.matchId, game: 'auction', kind: 'game',
          // The match's own end, so a persistence that runs past UTC midnight uses the day it was played on.
          finishedAt: endedAt(state),
          ...(origin === 'queue' ? { good: row.ranking.rank === 1 } : { good: false, played: false, reason: 'friend_room' }),
        }, { mustQueue: true });
        coins = origin === 'queue' ? counted?.coins ?? 0 : 0;
        if (origin === 'queue' && !counted) waitingUserIds.push(row.userId);
      } else {
        coins = auctionCoinsForPlacement(row.ranking.rank);
      }
      coinsByUserId[row.userId] = coins;
      const points = apByUserId ? AUCTION2_POINTS_BY_RANK[row.ranking.rank] ?? 0 : 0;
      if (apByUserId) apByUserId[row.userId] = points;
      // The rewards pay their own coins, once per finish.
      await matchesRepo.addAuctionPayout(tx, row.userId, isRewardsEnabled() ? 0 : coins, points);
    }
    return { coinsByUserId, ...(apByUserId ? { apByUserId } : {}), ...(isRewardsEnabled() && origin === 'queue' ? { byRewards: true } : {}), ...(waitingUserIds.length > 0 ? { waitingUserIds } : {}) };
  });
  if (!payout) {
    const other = await loadAuction2Payout(state.matchId);
    return other && !other.unrecorded ? other : NOTHING;
  }
  const { coinsByUserId, apByUserId } = payout;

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
  return { persisted: true, coinsByUserId, apByUserId, ...(waitingUserIds.length > 0 ? { waitingUserIds } : {}) };
}
