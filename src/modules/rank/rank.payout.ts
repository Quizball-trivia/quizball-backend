import type { TransactionSql } from '../../db/index.js';
import { storeRepo } from '../store/store.repo.js';
import { db } from './rank.db.js';

/**
 * The one place ranked coins are decided and paid. A ranked match's coins are owed once, by its settlement, recorded
 * on that seat's receipt (`rating_changes`, keyed by match and seat); nothing else (daily rewards, a later consumer of
 * the outcome) may pay for the same finish.
 *
 * Every amount passes through the account's row for the UTC day the match ENDED on (not the day it was settled, so a
 * late settlement across midnight pays exactly what an immediate one would). The row is locked for the settlement, so
 * a per-account daily allowance (full pay for the first N ranked matches of the day across all games, then less) can be
 * is enforced here atomically (`allowanceFor`).
 */
/**
 * One allowance across the main ranked modes (owner 2026-12-21): results pay while the UTC day's ranked coins are under
 * this, which at 100 a game is the day's first three paying games.
 */
export const DAILY_RANKED_COINS = 300;
/** Added to the first QUALIFYING (paying) ranked result of each UTC day; none since the flat 100 a game. */
export const FIRST_RESULT_BONUS = 0;

export interface DayAllowanceInput {
  /** What this result is worth by itself (0: it does not qualify). */
  amount: number;
  /** Ranked coins and ranked results already counted for this account on that UTC day (read under the row's lock). */
  coinsToday: number;
  matchesToday: number;
}
/**
 * What a result pays after the day's rule: in full while the day's ranked coins are under the allowance (the result
 * that crosses it still pays in full), nothing after (the rank still moves); the day's first paying result gets the
 * bonus on top (a walk-out or a result that fails the participation rule earlier that day does not cost the bonus:
 * orchestrator's clarification of the owner's rule, 2026-11-29).
 */
export function allowanceFor(input: DayAllowanceInput): { coins: number; limited: boolean } {
  if (input.amount <= 0) return { coins: 0, limited: false };
  if (input.coinsToday >= DAILY_RANKED_COINS) return { coins: 0, limited: true };
  return { coins: input.amount + (input.coinsToday === 0 ? FIRST_RESULT_BONUS : 0), limited: false };
}

/**
 * What `userId` earns for one ranked result worth `amount` that ended at `at`, after the day's allowance; counted on
 * the day's row. `credit: false` for a guest (the coins are held on the receipt and paid at sign-up).
 */
export async function earnRankedCoins(tx: TransactionSql, input: { userId: string; amount: number; at: Date; credit: boolean }): Promise<{ coins: number; limited: boolean }> {
  await db(tx)`
    INSERT INTO ranked_coin_days (user_id, utc_day) VALUES (${input.userId}, (${input.at}::timestamptz AT TIME ZONE 'UTC')::date)
    ON CONFLICT (user_id, utc_day) DO NOTHING`;
  const [day] = await db(tx)<Array<{ coins: number; matches: number }>>`
    SELECT coins, matches FROM ranked_coin_days WHERE user_id = ${input.userId} AND utc_day = (${input.at}::timestamptz AT TIME ZONE 'UTC')::date FOR UPDATE`;
  const earned = allowanceFor({ amount: input.amount, coinsToday: day?.coins ?? 0, matchesToday: day?.matches ?? 0 });
  await db(tx)`
    UPDATE ranked_coin_days SET matches = matches + 1, coins = coins + ${earned.coins}, updated_at = now()
    WHERE user_id = ${input.userId} AND utc_day = (${input.at}::timestamptz AT TIME ZONE 'UTC')::date`;
  if (input.credit && earned.coins > 0) await creditRankedCoins(tx, input.userId, earned.coins);
  return earned;
}

/** A guest's day rows become the account's when its record is claimed (the allowance follows the person). */
export async function moveRankedDays(tx: TransactionSql, guestUserId: string, memberUserId: string): Promise<void> {
  await db(tx)`
    INSERT INTO ranked_coin_days (user_id, utc_day, matches, coins)
    SELECT ${memberUserId}, utc_day, matches, coins FROM ranked_coin_days WHERE user_id = ${guestUserId}
    ON CONFLICT (user_id, utc_day) DO UPDATE SET matches = ranked_coin_days.matches + EXCLUDED.matches, coins = ranked_coin_days.coins + EXCLUDED.coins, updated_at = now()`;
  await db(tx)`DELETE FROM ranked_coin_days WHERE user_id = ${guestUserId}`;
}

/** The wallet write of ranked coins (a settlement's own, or a guest's held coins at sign-up). The only one. */
export async function creditRankedCoins(tx: TransactionSql, userId: string, coins: number): Promise<void> {
  if (coins > 0) await storeRepo.addCoinsInTx(tx, userId, coins);
}

/**
 * Coins held on a receipt for the producing game's own check (`coin_rule` 'held'): the amount and its place in the
 * day's allowance were decided at settlement. Releasing credits the wallet once (a second call finds nothing held);
 * a deleted account's are voided instead.
 */
export async function releaseHeldRankedCoins(tx: TransactionSql, source: string, matchId: string, seatUserId: string): Promise<number> {
  const [held] = await db(tx)<Array<{ rated_user_id: string; pending_coins: number; gone: boolean }>>`
    SELECT c.rated_user_id, c.pending_coins, COALESCE(u.is_deleted OR u.deleted_at IS NOT NULL, true) AS gone
      FROM rating_changes c LEFT JOIN users u ON u.id = c.rated_user_id
     WHERE c.source = ${source} AND c.match_id = ${matchId} AND c.seat_user_id = ${seatUserId} AND c.coin_rule = 'held'
       FOR UPDATE OF c`;
  if (!held) return 0;
  if (held.gone) { await voidHeldRankedCoins(tx, source, matchId, seatUserId); return 0; }
  await db(tx)`
    UPDATE rating_changes SET coins = pending_coins, pending_coins = 0, coin_rule = 'paid'
     WHERE source = ${source} AND match_id = ${matchId} AND seat_user_id = ${seatUserId} AND coin_rule = 'held'`;
  await creditRankedCoins(tx, held.rated_user_id, held.pending_coins);
  return held.pending_coins;
}

/** The check refused them: nothing is paid, and the day gets back the room they took (once). */
export async function voidHeldRankedCoins(tx: TransactionSql, source: string, matchId: string, seatUserId: string): Promise<number> {
  const [held] = await db(tx)<Array<{ rated_user_id: string; pending_coins: number; event_at: Date }>>`
    SELECT rated_user_id, pending_coins, event_at FROM rating_changes
     WHERE source = ${source} AND match_id = ${matchId} AND seat_user_id = ${seatUserId} AND coin_rule = 'held' FOR UPDATE`;
  if (!held) return 0;
  await db(tx)`
    UPDATE rating_changes SET pending_coins = 0, coin_rule = 'voided'
     WHERE source = ${source} AND match_id = ${matchId} AND seat_user_id = ${seatUserId} AND coin_rule = 'held'`;
  await db(tx)`
    UPDATE ranked_coin_days SET coins = GREATEST(0, coins - ${held.pending_coins}), updated_at = now()
     WHERE user_id = ${held.rated_user_id} AND utc_day = (${held.event_at}::timestamptz AT TIME ZONE 'UTC')::date`;
  return held.pending_coins;
}

/**
 * The producing game's check on a held side ended: `released` pays the held coins, `refused` voids them. Safe before
 * the result is settled too: the verdict is then written on the stored outcome's side (the settlement reads it there),
 * so the order of the admin's decision and the settlement never matters. The outcome row's lock orders the two.
 */
export async function resolveRankedHold(tx: TransactionSql, source: string, matchId: string, seatUserId: string, verdict: 'released' | 'refused'): Promise<number> {
  const [outcome] = await db(tx)<Array<{ settled: boolean }>>`
    SELECT settled_at IS NOT NULL AS settled FROM rated_outcomes WHERE source = ${source} AND match_id = ${matchId} FOR UPDATE`;
  if (!outcome) return 0;
  if (outcome.settled) return verdict === 'released' ? releaseHeldRankedCoins(tx, source, matchId, seatUserId) : voidHeldRankedCoins(tx, source, matchId, seatUserId);
  await db(tx)`
    UPDATE rated_outcomes SET outcome = jsonb_set(outcome, '{sides}', (
      SELECT jsonb_agg(CASE WHEN s->>'userId' = ${seatUserId}::text AND s->>'hold' = 'true'
                            THEN (s - 'hold') || ${verdict === 'refused' ? '{"withhold":true}' : '{}'}::text::jsonb ELSE s END ORDER BY ord)
        FROM jsonb_array_elements(outcome->'sides') WITH ORDINALITY AS t(s, ord)))
     WHERE source = ${source} AND match_id = ${matchId} AND outcome ? 'sides'`;
  return 0;
}
