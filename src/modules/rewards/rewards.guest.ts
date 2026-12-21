import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { GUEST_COINS_CAP } from '../rank/rank.games.js';
import { rankRepo } from '../rank/rank.repo.js';
import { storeRepo } from '../store/store.repo.js';
import {
  GAMES_PER_DAY, MIN_PLAY_MS, firstFinishCoins, localDay, nextMidnight, utcDay,
} from './rewards.rules.js';
import { ensureProfile, isRewardsEnabled, rewardsReady, type FinishInput } from './rewards.service.js';

const db = (q?: TransactionSql | typeof sql) => (q ?? sql) as typeof sql;

/**
 * What a guest's first verified finish puts on the tray (the amount Matchday 1 paid before the calendar stopped
 * paying): the sign-up offer keeps something to claim.
 */
export const GUEST_WELCOME_COINS = 100;

/** `trayOnly`: a closed (archive) day, which a member earns nothing for: it counts for Matchday 1 and Debut only. */
export type GuestFinishInput = Omit<FinishInput, 'userId'> & { guestId: string; trayOnly?: boolean };

export interface GuestTray {
  matchday: boolean;
  debut: boolean;
  coins: number;
  cap: number;
  claimed: boolean;
}

/**
 * The guest tray (PROGRESSION R15): a guest session's verified finishes earn what a member's would — Matchday 1, Debut
 * and first-finish coins under the same per-day caps — held on the tray until a genuine sign-up claims it once. Keyed by
 * the guest session; a finish after the claim adds nothing (the account plays as itself from then on).
 */
export async function recordGuestFinishInTx(tx: TransactionSql, input: GuestFinishInput): Promise<void> {
  if (!isRewardsEnabled() || !(await rewardsReady(tx))) return;
  const q = db(tx);
  await q`INSERT INTO reward_guest_trays (guest_id) VALUES (${input.guestId}) ON CONFLICT (guest_id) DO NOTHING`;
  const [tray] = await q<Array<{ first_finish_at: Date | null; claimed_by: string | null }>>`
    SELECT first_finish_at, claimed_by FROM reward_guest_trays WHERE guest_id = ${input.guestId} FOR UPDATE`;
  if (!tray || tray.claimed_by) return;
  const [seen] = await q`SELECT 1 FROM reward_guest_finishes WHERE source = ${input.source} AND ref = ${input.ref} AND guest_id = ${input.guestId}`;
  if (seen) return;
  const at = input.finishedAt;
  const uDay = utcDay(at);
  const tooShort = input.startedAt != null && at.getTime() - input.startedAt.getTime() < (input.minPlayMs ?? MIN_PLAY_MS);
  const record = (outcome: string, coins: number) => q`
    INSERT INTO reward_guest_finishes (source, ref, guest_id, game_key, kind, utc_day, coins, outcome)
    VALUES (${input.source}, ${input.ref}, ${input.guestId}, ${input.game}, ${input.kind}, ${uDay}, ${coins}, ${outcome})`;
  if (input.played === false || tooShort) {
    await record('not_eligible', 0);
    return;
  }
  let coins = 0;
  // Matchday 1 (the tray holds one) and Debut, on the first verified finish.
  if (!tray.first_finish_at) coins += GUEST_WELCOME_COINS;
  const [day] = await q<Array<{ games: number; dailies: number; paid: boolean }>>`
    SELECT COUNT(*)::int AS games, (COUNT(*) FILTER (WHERE kind = 'daily'))::int AS dailies,
           bool_or(game_key = ${input.game}) AS paid
    FROM reward_guest_finishes WHERE guest_id = ${input.guestId} AND utc_day = ${uDay} AND coins > 0 AND outcome = 'counted'`;
  let outcome = 'counted';
  if (input.trayOnly) outcome = 'tray_only';
  else if (day?.paid) outcome = 'replay';
  else if ((day?.games ?? 0) >= GAMES_PER_DAY) outcome = 'capped';
  else {
    const pay = firstFinishCoins(input.kind, input.game);
    // A game paid elsewhere for members (a ranked result, the streak game) has no first-finish pay to hold.
    if (pay.base + pay.bonus === 0) outcome = 'tray_only';
    coins += pay.base + pay.bonus;
  }
  // The first finish's coins are recorded on its row (the per-game-day key); Matchday 1's ride on the tray.
  const firstCoins = outcome === 'counted' ? coins - (tray.first_finish_at ? 0 : GUEST_WELCOME_COINS) : 0;
  await record(outcome, firstCoins);
  await q`
    UPDATE reward_guest_trays SET coins = coins + ${coins}, debut = true, first_finish_at = COALESCE(first_finish_at, ${at}), updated_at = now()
    WHERE guest_id = ${input.guestId}`;
}

/** The same from inside a game's transaction, never failing it (a guest's tray is best effort). */
export async function recordGuestFinishSafely(tx: TransactionSql, input: GuestFinishInput): Promise<void> {
  if (!isRewardsEnabled()) return;
  try {
    await (tx as unknown as { savepoint<T>(fn: (sp: TransactionSql) => Promise<T>): Promise<T> }).savepoint((sp) => recordGuestFinishInTx(sp, input));
  } catch (error) {
    logger.warn({ err: error, source: input.source, ref: input.ref }, 'Guest tray could not record a finish');
  }
}

/** A ranked guest seat (a guest users row): its guest session, when it has one. */
export async function guestSessionOf(guestUserId: string): Promise<string | null> {
  const [row] = await sql<Array<{ subject: string }>>`
    SELECT subject FROM user_identities WHERE provider = 'guest' AND user_id = ${guestUserId} LIMIT 1`;
  return row?.subject ?? null;
}

export async function guestTray(guestId: string): Promise<GuestTray | null> {
  if (!isRewardsEnabled() || !(await rewardsReady())) return null;
  const [tray] = await sql<Array<{ first_finish_at: Date | null; coins: number; debut: boolean; claimed_by: string | null }>>`
    SELECT first_finish_at, coins, debut, claimed_by FROM reward_guest_trays WHERE guest_id = ${guestId}`;
  return {
    matchday: Boolean(tray?.first_finish_at), debut: Boolean(tray?.debut), coins: Math.min(tray?.coins ?? 0, GUEST_COINS_CAP),
    cap: GUEST_COINS_CAP, claimed: Boolean(tray?.claimed_by),
  };
}

/**
 * A genuine sign-up claims the guest session's tray, once: one claim per guest session and per account (the tray's
 * claimed_by is unique). Coins share the 3,000 guest cap with the guest's held ranked coins: when the rank layer claimed
 * that guest's record for this account, the tray is paid through its claim row (`rankRepo.payGuestCoins`, the shared
 * cap counter); otherwise up to 3,000 here. Matchday 1 becomes the account's first Matchday (only if it has none) and
 * Debut its badge. Runs inside the sign-up's transaction, after the rank claim; never fails it.
 */
export async function claimGuestTrayTx(tx: TransactionSql, guestId: string, memberUserId: string, guestUserId: string | null): Promise<boolean> {
  if (!isRewardsEnabled()) return false;
  try {
    return await (tx as unknown as { savepoint<T>(fn: (sp: TransactionSql) => Promise<T>): Promise<T> }).savepoint(async (sp) => {
      if (!(await rewardsReady(sp))) return false;
      const q = db(sp);
      const [member] = await q<Array<{ country: string | null; ok: boolean }>>`
        SELECT country, NOT (is_guest OR is_ai OR is_deleted OR deleted_at IS NOT NULL OR partner_slug IS NOT NULL) AS ok
        FROM users WHERE id = ${memberUserId} FOR NO KEY UPDATE`;
      if (!member?.ok) return false;
      const [tray] = await q<Array<{ first_finish_at: Date | null; coins: number; debut: boolean; claimed_by: string | null }>>`
        SELECT first_finish_at, coins, debut, claimed_by FROM reward_guest_trays WHERE guest_id = ${guestId} FOR UPDATE`;
      if (!tray || tray.claimed_by || !tray.first_finish_at) return false;
      const [taken] = await q`SELECT 1 FROM reward_guest_trays WHERE claimed_by = ${memberUserId}`;
      if (taken) return false;

      // An account that already has a Matchday keeps its own: the tray's Matchday 1 coins aren't paid on top.
      const [any] = await q`SELECT 1 FROM reward_matchdays WHERE user_id = ${memberUserId} LIMIT 1`;
      const owed = Math.max(0, tray.coins - (any ? GUEST_WELCOME_COINS : 0));
      // The shared 3,000 cap: through the rank layer's claim row when it claimed this guest for this account (its own
      // savepoint: a failure there pays nothing rather than going around the cap).
      let paid = Math.min(owed, GUEST_COINS_CAP);
      if (guestUserId) {
        try {
          const shared = await (sp as unknown as { savepoint<T>(fn: (inner: TransactionSql) => Promise<T>): Promise<T> }).savepoint((inner) => rankRepo.payGuestCoins(inner, guestUserId, owed));
          if (shared) paid = shared.memberId === memberUserId ? shared.paid : 0;
        } catch (error) {
          logger.warn({ err: error, guestId }, 'Guest tray coins could not be checked against the rank claim; none paid');
          paid = 0;
        }
      }
      await q`UPDATE reward_guest_trays SET claimed_by = ${memberUserId}, claimed_at = now(), claimed_coins = ${paid}, updated_at = now() WHERE guest_id = ${guestId}`;
      if (paid > 0) await storeRepo.addCoinsInTx(sp, memberUserId, paid);
      await q`
        INSERT INTO reward_receipts (key, user_id, kind, coins, items, finish_source, finish_ref, detail)
        VALUES (${`guest_tray:${memberUserId}`}, ${memberUserId}, 'guest_tray', ${paid}, '[]'::jsonb, 'guest_tray', ${guestId},
                ${q.json({ trayCoins: tray.coins, matchday: true, debut: tray.debut })})
        ON CONFLICT (key) DO NOTHING`;

      // Matchday 1: the guest's first finish becomes the account's first Matchday, when it has none yet.
      if (!any) {
        const profile = await ensureProfile(sp, memberUserId, member.country);
        const day = localDay(tray.first_finish_at, profile.time_zone);
        await q`
          INSERT INTO reward_matchdays (user_id, local_day, time_zone, number, first_finish_at, ends_at, finish_source, finish_ref)
          VALUES (${memberUserId}, ${day}, ${profile.time_zone}, 1, ${tray.first_finish_at}, ${nextMidnight(tray.first_finish_at, profile.time_zone)}, 'guest_tray', ${guestId})
          ON CONFLICT DO NOTHING`;
        await q`
          INSERT INTO reward_receipts (key, user_id, kind, coins, local_day, finish_source, finish_ref, detail)
          VALUES (${`matchday:${memberUserId}:${day}`}, ${memberUserId}, 'matchday', 0, ${day}, 'guest_tray', ${guestId}, ${q.json({ number: 1, step: 1, fromTray: true })})
          ON CONFLICT (key) DO NOTHING`;
      }
      if (tray.debut) {
        const [has] = await q`SELECT 1 FROM user_achievements WHERE user_id = ${memberUserId} AND achievement_id = 'debut_match' AND unlocked_at IS NOT NULL`;
        if (!has) {
          await q`
            INSERT INTO user_achievements (user_id, achievement_id, progress, unlocked_at) VALUES (${memberUserId}, 'debut_match', 1, ${tray.first_finish_at})
            ON CONFLICT (user_id, achievement_id) DO UPDATE SET progress = GREATEST(user_achievements.progress, 1),
              unlocked_at = COALESCE(user_achievements.unlocked_at, EXCLUDED.unlocked_at), updated_at = now()`;
          await q`
            INSERT INTO reward_receipts (key, user_id, kind, coins, finish_source, finish_ref)
            VALUES (${`debut:${memberUserId}`}, ${memberUserId}, 'debut', 0, 'guest_tray', ${guestId}) ON CONFLICT (key) DO NOTHING`;
        }
      }
      return true;
    });
  } catch (error) {
    logger.warn({ err: error, guestId, memberUserId }, 'Guest tray could not be claimed at sign-up');
    return false;
  }
}
