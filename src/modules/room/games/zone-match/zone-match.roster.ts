import type { TransactionSql } from '../../../../db/index.js';
import { sql } from '../../../../db/index.js';
import { logger } from '../../../../core/logger.js';
import { loadBotTuning } from '../../../bots/tuning/tuning-config.service.js';
import { drawWish, NEAR_ELO, opponentAgain, opponentCandidates, standingOf, type Opponent } from '../../../matchmaking/opponent-pick.js';
import { PARTNER_BOT_COUNTRIES } from '../../../partners/games/ranked/ranked-policy.js';
import { START_MMR } from '../../../rank/rank.formula.js';
import { db } from '../../../rank/rank.db.js';
import { rankRepo } from '../../../rank/rank.repo.js';
import { syntheticBotsRepo } from '../../../synthetic-bots/synthetic-bots.repo.js';
import { ZONE_RANK_KEY } from './zone-match.rank.js';

/**
 * Quiz Match's computer opponent from the shared roster (the same players every ranked game seats): booked under the
 * queue's lobby while the match is being created, then under the match. Both are the room bookings the reservation
 * sweeper and the match's own end already know how to free.
 */
const HOLDER = `room:${ZONE_RANK_KEY}:${process.pid}`;
/** Long enough to deal and create the match; a start that died leaves the bot free after it. */
const BOOKING_MS = 60_000;
const MATCH_MS = 4 * 60 * 60 * 1000;

/**
 * Books an opponent for this player; null (no season, nobody free, a failed read) seats a per-match one instead.
 * `again` (a rematch): that opponent and no other.
 */
export async function reserveZoneBot(humanId: string, lobbyId: string, again?: string): Promise<Opponent | null> {
  try {
    const season = await rankRepo.openSeason();
    if (!season) return null;
    if (again) {
      const rival = await opponentAgain(undefined, { gameKey: ZONE_RANK_KEY, seasonId: season.id, userId: again, tuning: await loadBotTuning() });
      const row = rival && (await syntheticBotsRepo.acquireReservation({ botUserId: rival.userId, lobbyId, holder: HOLDER, expiresAt: new Date(Date.now() + BOOKING_MS) }));
      return row ? rival : null;
    }
    const [human, tuning] = await Promise.all([standingOf(undefined, humanId, ZONE_RANK_KEY, season.id), loadBotTuning()]);
    const candidates = await opponentCandidates(undefined, { gameKey: ZONE_RANK_KEY, seasonId: season.id, humans: [humanId], wish: drawWish(human.elo, human.placed), tuning });
    for (const bot of candidates) {
      const row = await syntheticBotsRepo.acquireReservation({ botUserId: bot.userId, lobbyId, holder: HOLDER, expiresAt: new Date(Date.now() + BOOKING_MS) });
      if (row) return bot;
    }
  } catch (error) {
    logger.warn({ err: error, humanId }, 'Quiz Match roster opponent unavailable: seating a per-match one');
  }
  return null;
}

/** Computer players a partner's player met in their last matches: others come first. */
const PARTNER_RECENT = 10;

/**
 * Books an opponent for a partner's player (Freecroco): one of the country's, not just met. It plays at the ordinary
 * strength whoever it is (a partner's match has no admission that would pin another), and nobody's rating moves. Any
 * country when none of the country's is free; null seats a per-match one.
 */
export async function reservePartnerZoneBot(humanId: string, lobbyId: string): Promise<Opponent | null> {
  try {
    const [season, tuning, met] = await Promise.all([
      rankRepo.openSeason(),
      loadBotTuning(),
      sql<Array<{ userId: string }>>`
        SELECT o.user_id AS "userId" FROM (
          SELECT room_match_id, created_at FROM partner_ranked_entries
          WHERE user_id = ${humanId} AND room_match_id IS NOT NULL ORDER BY created_at DESC LIMIT ${PARTNER_RECENT}
        ) e JOIN room_seats o ON o.match_id = e.room_match_id AND o.user_id <> ${humanId}`,
    ]);
    const near = { gameKey: ZONE_RANK_KEY, seasonId: season?.id ?? 0, humans: [humanId], wish: { lo: START_MMR - NEAR_ELO, hi: START_MMR + NEAR_ELO }, tuning };
    const seated = met.map(({ userId }) => ({ userId, country: null }));
    for (const choice of [{ seated, countries: PARTNER_BOT_COUNTRIES }, { countries: PARTNER_BOT_COUNTRIES }, {}]) {
      for (const bot of await opponentCandidates(undefined, { ...near, ...choice })) {
        const row = await syntheticBotsRepo.acquireReservation({ botUserId: bot.userId, lobbyId, holder: HOLDER, expiresAt: new Date(Date.now() + BOOKING_MS) });
        if (row) return bot;
      }
    }
  } catch (error) {
    logger.warn({ err: error, humanId }, 'Partner Kick Off roster opponent unavailable: seating a per-match one');
  }
  return null;
}

export async function bindZoneBotTx(tx: TransactionSql, botUserId: string, lobbyId: string, matchId: string): Promise<void> {
  const bound = await db(tx)`
    UPDATE synthetic_bot_reservations SET match_id = ${matchId}, expires_at = clock_timestamp() + make_interval(secs => ${MATCH_MS / 1000})
    WHERE bot_user_id = ${botUserId} AND lobby_id = ${lobbyId} AND match_id IS NULL`;
  if (bound.count !== 1) throw new Error('ZONE_BOT_BOOKING_LOST');
  await syntheticBotsRepo.bumpMatchesTodayAndSelectedAtTx(tx, botUserId);
}

/** The match is over: its computer player may be picked again (a rated match's outcome does the same for its own). */
export async function freeZoneBotTx(tx: TransactionSql, matchId: string): Promise<void> {
  await db(tx)`DELETE FROM synthetic_bot_reservations WHERE match_id = ${matchId} AND holder LIKE 'room:%'`;
}

/** A start that failed before its match existed. */
export async function releaseZoneBot(lobbyId: string): Promise<void> {
  await sql`DELETE FROM synthetic_bot_reservations WHERE lobby_id = ${lobbyId} AND match_id IS NULL AND holder LIKE 'room:%'`;
}
