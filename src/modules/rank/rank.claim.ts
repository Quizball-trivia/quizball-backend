import type { TransactionSql } from '../../db/index.js';
import { rankedLayerConfigured } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { db, lockRankSubject } from './rank.db.js';
import { PLACEMENT_GAMES } from './rank.formula.js';
import { rankRepo } from './rank.repo.js';
import { besideTx } from '../../db/beside.js';
import { karmaService } from '../karma/karma.service.js';
import { creditRankedCoins, moveRankedDays } from './rank.payout.js';
import type { GameRatingRow } from './rank.types.js';

/** Guest ranks move to accounts only while a ranked game is configured (none: no claim, no query). */
export const rankClaimsOn = (): boolean => rankedLayerConfigured();

let clockColumn = false;

/** Which of two records of one game and season an account keeps: the placed one, then more RP, then more games. */
const better = (a: GameRatingRow, b: GameRatingRow): GameRatingRow => {
  const placed = (r: GameRatingRow) => (r.placement_played >= PLACEMENT_GAMES ? 1 : 0);
  if (placed(a) !== placed(b)) return placed(a) > placed(b) ? a : b;
  if (placed(a) === 1 && a.rp !== b.rp) return a.rp > b.rp ? a : b;
  if (a.games !== b.games) return a.games > b.games ? a : b;
  return a.mmr >= b.mmr ? a : b;
};

/**
 * A guest signed up: its provisional ranks become the account's, once. Runs inside the sign-up's own transaction (the
 * one that links the guest session), under the guest's rank lock, so a settlement of one of the guest's matches either
 * finished before or resolves to the account afterwards (see rank.settle). For each game and season the account keeps
 * the better whole record (placement, RP, counts move together; the other one is dropped), and is paid the coins the
 * guest's matches earned (held on their receipts), up to the cap. The guest's open searches
 * end, and a claimed guest is refused new rated searches. One claim per guest AND one per account (both unique in the
 * table): a second call for the same guest, or another guest record for an account that already took one, changes
 * nothing, so neither the rank nor the coin cap can be multiplied. Late results and retries read that same claim row.
 * Never throws for missing tables' sake: sign-up must not depend on the rank layer being deployed.
 */
export async function claimGuestRankTx(tx: TransactionSql, guestUserId: string, memberUserId: string, linkType: 'signup' | 'existing_member', linkClockAt?: Date): Promise<boolean> {
  if (guestUserId === memberUserId || !rankClaimsOn()) return false;
  // A savepoint: a failure here (the tables not deployed yet, a lock timeout) rolls back only the claim.
  try {
    return await (tx as unknown as { savepoint<T>(fn: (sp: TransactionSql) => Promise<T>): Promise<T> }).savepoint(async (sp) => {
      // Both identities, in id order (a settlement takes its seats' locks the same way).
      for (const subject of [guestUserId, memberUserId].sort()) await lockRankSubject(sp, subject);
      // The user rows first, in id order, like every writer of a rank (see rankRepo.deleted): no lock is ever taken in
      // the opposite order to a settlement's. An account whose deletion was finalized takes nothing.
      const users = await db(sp)<Array<{ id: string; gone: boolean }>>`
        SELECT id, (is_deleted OR deleted_at IS NOT NULL) AS gone FROM users WHERE id IN (${guestUserId}, ${memberUserId}) ORDER BY id FOR NO KEY UPDATE`;
      if (users.some((u) => u.id === memberUserId && u.gone)) return false;
      // Signed up: the guest's open search ends whatever else happens here.
      await db(sp)`UPDATE room_searches SET status = 'cancelled', reason = 'claimed', updated_at = now() WHERE user_id = ${guestUserId} AND status = 'searching'`;
      // A guest record with nothing in it does not use up the account's one claim (a guest who plays later is claimed then).
      if (!(await rankRepo.hasGuestRecord(sp, guestUserId))) return false;
      // Made inside the link: the link's wall-clock time goes with it (a season close's cut-off). A claim repaired later
      // has none (the close then uses the link's own linked_at).
      if (linkClockAt && !clockColumn) {
        const [col] = await db(sp)<Array<{ ok: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'rank_claims' AND column_name = 'link_clock_at') AS ok`;
        clockColumn = col?.ok === true;
      }
      const claimed = linkClockAt && clockColumn
        ? await db(sp)`
            INSERT INTO rank_claims (guest_user_id, member_user_id, link_type, link_clock_at) VALUES (${guestUserId}, ${memberUserId}, ${linkType}, ${linkClockAt})
            ON CONFLICT DO NOTHING`
        : await db(sp)`
            INSERT INTO rank_claims (guest_user_id, member_user_id, link_type) VALUES (${guestUserId}, ${memberUserId}, ${linkType})
            ON CONFLICT DO NOTHING`;
      if (claimed.count === 0) return false;
      const rows = await db(sp)<GameRatingRow[]>`
        SELECT subject_kind, subject_id, game_key, season_id, mmr, rp, placement_played, games, wins, draws, losses, peak_rp, last_played_at
        FROM game_ratings WHERE subject_id IN (${guestUserId}, ${memberUserId}) ORDER BY subject_id, game_key, season_id FOR UPDATE`;
      for (const mine of rows.filter((r) => r.subject_id === guestUserId)) {
        const theirs = rows.find((r) => r.subject_id === memberUserId && r.game_key === mine.game_key && r.season_id === mine.season_id);
        if (theirs && better(theirs, mine) === theirs) {
          await db(sp)`DELETE FROM game_ratings WHERE subject_id = ${guestUserId} AND game_key = ${mine.game_key} AND season_id = ${mine.season_id}`;
          continue;
        }
        if (theirs) await db(sp)`DELETE FROM game_ratings WHERE subject_id = ${memberUserId} AND game_key = ${mine.game_key} AND season_id = ${mine.season_id}`;
        await db(sp)`
          UPDATE game_ratings SET subject_id = ${memberUserId}, subject_kind = 'user', updated_at = clock_timestamp()
          WHERE subject_id = ${guestUserId} AND game_key = ${mine.game_key} AND season_id = ${mine.season_id}`;
      }
      // The coins the guest's matches earned, once, up to the cap (the claim row above is what makes it once).
      await moveRankedDays(sp, guestUserId, memberUserId);
      const coins = await rankRepo.payGuestCoins(sp, guestUserId, null);
      if (coins) await creditRankedCoins(sp, memberUserId, coins.paid);
      await besideTx(sp, (inner) => karmaService.claimTx(inner, guestUserId, memberUserId), (error) => {
        logger.warn({ err: error, guestUserId, memberUserId }, 'Guest karma could not be carried over');
      });
      return true;
    });
  } catch (error) {
    logger.warn({ err: error, guestUserId, memberUserId }, 'Guest rank could not be claimed at sign-up (the account starts without it)');
    return false;
  }
}
