import { isRewardsEnabled, recordFinishOrQueue } from '../../modules/rewards/rewards.service.js';
import { trackAuctionMatchCompleted } from '../../core/analytics/game-events.js';
import { logger } from '../../core/logger.js';
import { matchesRepo } from '../../modules/matches/matches.repo.js';
import { matchesService } from '../../modules/matches/matches.service.js';
import { usersRepo } from '../../modules/users/users.repo.js';
import {
  auctionMatchOrigin,
  type AuctionMatchState,
} from '../../modules/auction/auction-match-state.js';

const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;

/** Keep a value within the signed int32 range of the total_points column. */
function clampInt32(value: number): number {
  return Math.max(INT32_MIN, Math.min(INT32_MAX, value));
}

// Coin participation rewards, granted once per settled auction match to each
// real human who reaches the finish (a forfeiter's seat is gone by then, so
// they get nothing). Win (1st place) pays more; any other finish still pays.
//
// These are the amounts while the Season 3 rewards are OFF. With them on, a
// queue match pays the flat ranked amount through the day's ranked allowance
// (rewards.service: RANKED_FINISH_GAMES) and a friend room pays nothing.
export const AUCTION_WIN_COINS = 500;
export const AUCTION_FINISH_COINS = 300;

export function auctionCoinsForPlacement(placement: number): number {
  return placement === 1 ? AUCTION_WIN_COINS : AUCTION_FINISH_COINS;
}

/**
 * Auction Points by final placement — the auction leaderboard currency. All
 * positive: AP is never lost, so a bad match costs nothing and only the upside
 * varies. Any placement past 3rd pays 0 (a 3-seat match has no 4th, but the
 * lookup stays total rather than assuming seat count).
 */
export const AUCTION_POINTS_BY_PLACEMENT: Readonly<Record<number, number>> = {
  1: 50,
  2: 30,
  3: 10,
};

export function auctionPointsForPlacement(placement: number): number {
  return AUCTION_POINTS_BY_PLACEMENT[placement] ?? 0;
}

/**
 * Persist a FINISHED auction match to Postgres so it appears in Recent Matches
 * and stats — the same `matches` + `match_players` tables ranked/friendly/party
 * use. Auction lived only in Redis before this. Also grants coin rewards to the
 * real humans who finished. Returns the coins granted per userId (empty on a
 * no-op / already-persisted / failure) so the realtime layer can tell each
 * client what they earned.
 *
 * EPHEMERAL bot seats aren't real users, so we create synthetic `is_ai` user
 * rows for them (mirroring how ranked/party persist AI opponents); orphaned AI
 * users are swept by the existing cleanup in matchesService. PERSISTENT roster
 * bots keep their own user id, so their auction matches appear in their public
 * history like any player's — but they are still paid nothing (see the reward
 * loop below).
 *
 * Idempotent: createAuctionMatch is ON CONFLICT DO NOTHING and gates everything
 * after it (coins and AP included), so a retry / double-finish never double-pays.
 */
export interface AuctionMatchRewards {
  /** Coins granted per userId (every mode/origin). */
  coinsByUserId: Record<string, number>;
  /**
   * Auction Points per real-human userId — QUEUE matches only. `undefined` means
   * this match awards no AP at all (friendly/lobby), which the client renders by
   * hiding AP entirely; that is deliberately distinct from a present map whose
   * entry is 0 (a forfeiter, who played but earned nothing).
   */
  apByUserId?: Record<string, number>;
}

const NO_REWARDS: AuctionMatchRewards = Object.freeze({
  coinsByUserId: {},
});

export async function persistFinishedAuctionMatch(
  state: AuctionMatchState,
): Promise<AuctionMatchRewards> {
  if (state.phase !== 'finished' || !state.rankings) return NO_REWARDS;

  try {
    // 1) Create the match row (id = the auction's own match id). The "newly
    // created" result is our once-per-match guard for everything below
    // (stats + coins) — a re-finish hits ON CONFLICT and returns no row.
    const created = await matchesRepo.createAuctionMatch({
      id: state.matchId,
      // The game page's record: a lobby match files under Friends, and the table's size and walk-outs survive the
      // later cleanup of throwaway bot users (an ephemeral bot has no userId here).
      statePayload: {
        origin: auctionMatchOrigin(state),
        rankings: state.rankings.map((ranking) => ({ userId: ranking.userId ?? null, rank: ranking.rank, forfeited: Boolean(ranking.player?.forfeited) })),
      },
    });
    if (!created) {
      // Already persisted (ON CONFLICT DO NOTHING) — nothing to do.
      return NO_REWARDS;
    }

    // 2) Resolve a DB user id for every seat (synthetic AI user for bots).
    const seatRows = await Promise.all(
      state.rankings.map(async (ranking, index) => {
        const isBot = ranking.isBot;
        let userId = ranking.userId ?? null;

        // A PERSISTENT roster bot already has a real user row, so reuse its id:
        // the match then shows up in that bot's public match history, which is
        // what makes the roster human-passing. Only EPHEMERAL bots (no userId)
        // still get a throwaway is_ai user minted here.
        if (!userId) {
          const aiUser = await usersRepo.create({
            nickname: ranking.displayName || `AI ${index + 1}`,
            avatarUrl: ranking.player?.avatarUrl ?? null,
            isAi: true,
            aiKind: 'auction',
          });
          userId = aiUser.id;
        }

        return {
          userId,
          seat: index + 1,
          // The per-match score = the value players are ranked on (chemistry-
          // adjusted profit; can be negative). Clamped to the signed int32 range
          // of match_players.total_points so a pathologically valuable squad
          // can't overflow the column and abort persistence. A state started on
          // pre-adjustedProfit code and finished after a deploy lacks the field
          // — fall back to raw profit (then 0) instead of persisting NaN.
          totalPoints: clampInt32(
            Math.round(
              Number.isFinite(ranking.adjustedProfit)
                ? ranking.adjustedProfit
                : Number.isFinite(ranking.profit)
                  ? ranking.profit
                  : 0
            )
          ),
          placement: ranking.rank,
          isBot,
          forfeited: Boolean(ranking.player?.forfeited),
          ranking,
        };
      })
    );

    // 3) Insert match_players (team value + placement).
    await matchesRepo.insertAuctionMatchPlayers(
      state.matchId,
      seatRows.map(({ userId, seat, totalPoints, placement }) => ({ userId, seat, totalPoints, placement })),
    );

    // 4) Winner = the human/seat at placement 1; null on a tie (no sole 1st).
    const firsts = seatRows.filter((row) => row.placement === 1);
    const winnerId = firsts.length === 1 ? firsts[0].userId : null;

    // completeMatch flips status→completed, writes user_mode_match_stats per
    // player (wins/losses/draws by winnerId), same as every other mode.
    await matchesService.completeMatch(state.matchId, winnerId);

    // 5) Rewards — real humans only (bots have synthetic wallets we don't care
    // about), and never for forfeiters (quit/drop-out = 0). Gated by the
    // `created` guard above, so paid exactly once.
    //
    // Coins are paid in every auction match; Auction Points only in QUEUE
    // matches, so a friendly lobby can't be used to farm the leaderboard.
    const awardsAuctionPoints = auctionMatchOrigin(state) === 'queue';
    const coinsByUserId: Record<string, number> = {};
    // Left undefined for friendly matches so the payload omits AP entirely.
    const apByUserId: Record<string, number> | undefined = awardsAuctionPoints ? {} : undefined;

    for (const row of seatRows) {
      // Bots NEVER earn coins or Auction Points and never appear in either map —
      // persistent roster bots included, even though they now have a real user id
      // and real match history. The auction leaderboard has no rubber-band
      // governor yet, so letting bots accrue AP would be the be#175 failure mode
      // (bots crowding the human leaderboard) with no way to damp it.
      if (row.isBot) continue;
      // Guests (friend rooms) never earn coins or AP — reported at 0 like a forfeiter.
      if (row.ranking.player?.isGuest) {
        coinsByUserId[row.userId] = 0;
        if (apByUserId) apByUserId[row.userId] = 0;
        continue;
      }

      if (row.forfeited) {
        // A forfeiter earns nothing, but is still reported at 0 so the client
        // can show "0 AP" rather than falling back to the friendly-match state.
        if (apByUserId) apByUserId[row.userId] = 0;
        continue;
      }

      // Season 3 rewards on: the rewards pay a member's finished queue match (the flat ranked amount inside the day's
      // ranked allowance; own transaction, never fails the persistence) and nothing else pays. Friend lobbies pay
      // nothing. Off: the placement amounts, in every auction match.
      let coins = 0;
      if (isRewardsEnabled()) {
        if (awardsAuctionPoints) {
          const counted = await recordFinishOrQueue({
            userId: row.userId, source: 'auction', ref: state.matchId, game: 'auction', kind: 'game',
            finishedAt: Number.isFinite(Date.parse(String(state.updatedAt))) ? new Date(state.updatedAt) : new Date(), good: row.placement === 1,
            // A sole first place against at least one seat that stayed (a table everyone else walked out of is no win).
            online: { win: row.userId === winnerId && seatRows.some((other) => other.userId !== row.userId && !other.forfeited)
              && seatRows.every((other) => other.userId === row.userId || other.totalPoints < row.totalPoints) },
          }).catch((error) => { logger.warn({ err: error, matchId: state.matchId }, 'Auction finish could not be counted for rewards'); return null; });
          coins = counted?.coins ?? 0;
        } else {
          // A friend room pays nothing. Recorded as such, so a replayed result reads "the rewards paid 0" rather than
          // guessing from the switch.
          await recordFinishOrQueue({
            userId: row.userId, source: 'auction', ref: state.matchId, game: 'auction', kind: 'game',
            finishedAt: Number.isFinite(Date.parse(String(state.updatedAt))) ? new Date(state.updatedAt) : new Date(), good: false,
            played: false, reason: 'friend_room',
          }).catch((error) => logger.warn({ err: error, matchId: state.matchId }, 'Auction friend-room finish could not be recorded'));
        }
      } else {
        coins = auctionCoinsForPlacement(row.placement);
        await matchesRepo.addCoins(row.userId, coins);
      }
      coinsByUserId[row.userId] = coins;

      if (!apByUserId) continue;
      const points = auctionPointsForPlacement(row.placement);
      apByUserId[row.userId] = points;
      if (points <= 0) continue;
      await matchesRepo.addAuctionPoints(row.userId, points);
    }

    // Analytics: one `match_completed` per human seat, carrying placement and
    // the scoring figures — this is what makes auction bot balance answerable
    // in PostHog instead of by hand-written SQL against prod. Deliberately
    // AFTER the reward loop so coins/AP are known, and wrapped in its own
    // try/catch: rewards are already granted at this point, so an analytics
    // failure must not fall through to the outer catch and report NO_REWARDS.
    try {
      const humanSeats = seatRows.filter((row) => !row.isBot);
      const botSeatCount = seatRows.length - humanSeats.length;
      for (const row of humanSeats) {
        trackAuctionMatchCompleted({
          userId: row.userId,
          matchId: state.matchId,
          origin: auctionMatchOrigin(state),
          placement: row.placement,
          seatCount: seatRows.length,
          humanCount: humanSeats.length,
          botCount: botSeatCount,
          profit: row.ranking.profit,
          adjustedProfit: row.ranking.adjustedProfit,
          chemistry: row.ranking.chemistry,
          totalTrueValue: row.ranking.totalTrueValue,
          budgetRemaining: row.ranking.budgetRemaining,
          squadComplete: Boolean(row.ranking.isComplete),
          forfeited: row.forfeited,
          roundsPlayed: state.completedRounds.length,
          coinsEarned: coinsByUserId[row.userId] ?? 0,
          auctionPointsEarned: apByUserId ? (apByUserId[row.userId] ?? 0) : null,
          startedAt: state.createdAt,
          endedAt: state.updatedAt,
        });
      }
    } catch (error) {
      logger.warn(
        { error, matchId: state.matchId },
        'Failed to emit auction match analytics'
      );
    }

    logger.info(
      {
        matchId: state.matchId,
        winnerId,
        seats: seatRows.length,
        origin: auctionMatchOrigin(state),
        coinsByUserId,
        apByUserId,
      },
      'Persisted finished auction match'
    );
    return { coinsByUserId, apByUserId };
  } catch (error) {
    // Never let persistence failure break the live match flow — the match is
    // already over for players; log and move on.
    logger.error({ error, matchId: state.matchId }, 'Failed to persist auction match');
    return NO_REWARDS;
  }
}
