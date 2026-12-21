import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { placementProgress } from '../rank/rank.admission.js';
import { PLACEMENT_GAMES } from '../rank/rank.formula.js';
import { rankRepo } from '../rank/rank.repo.js';
import { rankSettleService } from '../rank/rank.settle.js';
import { drainPendingFinishes, isRewardsEnabled, recordFinish, rewardsReady } from './rewards.service.js';
import { guestSessionOf, recordGuestFinishInTx } from './rewards.guest.js';

/**
 * Ranked results count for Matchday and first-finish pay here, never in rank code: `rank.payout.ts` stays the only
 * writer of ranked coins. The input is the settlement's receipt (`rating_changes`, one per match and seat), so a ranked
 * finish is server-observed by construction and dated by when the match ended (`event_at`), not when it settled.
 *
 * Counted: the seat was the member account itself (a guest's seat earns nothing here, even once claimed), the match
 * ended after the rewards were switched on (`reward_activation`), and the settlement's participation verdict was 'paid'
 * or 'daily_limit' (the match was really played; no verdict = not counted). Told by the settle listener at once, and
 * caught up on the player's next rewards read (a replica that went down in between).
 */
interface RankedReceipt {
  source: string;
  match_id: string;
  rated_user_id: string;
  game_key: string;
  result: 'win' | 'draw' | 'loss';
  forfeit: boolean;
  coin_rule: string | null;
  event_at: Date;
}

const PLAYED_RULES = new Set(['paid', 'daily_limit']);

async function rankTablesKnown(): Promise<boolean> {
  const [row] = await sql<Array<{ ok: boolean }>>`SELECT to_regclass('public.rating_changes') IS NOT NULL AS ok`;
  return row?.ok === true;
}

async function count(receipt: RankedReceipt): Promise<void> {
  // Held for the producing game's own check: counted once it is released ('paid'), by the next catch-up.
  if (receipt.coin_rule === 'held') return;
  const played = receipt.coin_rule !== null && PLAYED_RULES.has(receipt.coin_rule);
  await recordFinish({
    userId: receipt.rated_user_id,
    source: `rank:${receipt.source}`,
    ref: receipt.match_id,
    game: `ranked:${receipt.game_key}`,
    kind: 'ranked',
    finishedAt: receipt.event_at,
    good: receipt.result === 'win',
    played,
    reason: played ? undefined : receipt.coin_rule ?? 'no_verdict',
    // Every rated match is a queue match (friend rooms have no admission). The repeat-pair discount is not applied:
    // it only exists between two people, so honouring it would tell a player who was a computer (STREAKS.md §4).
    online: { win: receipt.result === 'win' },
  });
}

const RECEIPT_COLUMNS = sql`rc.source, rc.match_id::text AS match_id, rc.rated_user_id, rc.game_key, rc.result, rc.forfeit, rc.coin_rule, rc.event_at`;

export async function countRankedMatch(source: string, matchId: string): Promise<void> {
  if (!isRewardsEnabled() || !(await rewardsReady())) return;
  // A guest seat (not yet claimed by an account) fills its guest session's tray.
  const guests = await sql<RankedReceipt[]>`
    SELECT ${RECEIPT_COLUMNS} FROM rating_changes rc JOIN reward_activation a ON rc.event_at >= a.activated_at
    WHERE rc.source = ${source} AND rc.match_id = ${matchId} AND rc.subject_kind = 'guest' AND rc.seat_user_id = rc.rated_user_id`;
  for (const g of guests) {
    const guestId = await guestSessionOf(g.rated_user_id);
    if (!guestId) continue;
    const played = g.coin_rule !== null && PLAYED_RULES.has(g.coin_rule);
    await sql.begin((tx) => recordGuestFinishInTx(tx, {
      guestId, source: `rank:${g.source}`, ref: g.match_id, game: `ranked:${g.game_key}`, kind: 'ranked',
      finishedAt: g.event_at, good: g.result === 'win', played,
    })).catch((error) => logger.warn({ err: error, matchId }, 'Guest tray could not record a ranked finish'));
  }
  const rows = await sql<RankedReceipt[]>`
    SELECT ${RECEIPT_COLUMNS} FROM rating_changes rc JOIN reward_activation a ON rc.event_at >= a.activated_at
    WHERE rc.source = ${source} AND rc.match_id = ${matchId} AND rc.subject_kind = 'user' AND rc.seat_user_id = rc.rated_user_id`;
  for (const row of rows) await count(row);
}

/** The player's ranked results since activation (last 14 days) not yet counted here (one index range per player). */
export async function catchUpRankedFinishes(userId: string): Promise<void> {
  if (!(await rankTablesKnown())) return;
  const rows = await sql<RankedReceipt[]>`
    SELECT ${RECEIPT_COLUMNS} FROM rating_changes rc JOIN reward_activation a ON rc.event_at >= a.activated_at
    WHERE rc.rated_user_id = ${userId} AND rc.seat_user_id = rc.rated_user_id AND rc.subject_kind = 'user'
      AND rc.event_at > now() - interval '14 days' AND rc.coin_rule IS DISTINCT FROM 'held'
      AND NOT EXISTS (
        SELECT 1 FROM reward_finishes f WHERE f.source = 'rank:' || rc.source AND f.ref = rc.match_id::text AND f.user_id = rc.rated_user_id)
    ORDER BY rc.event_at
    LIMIT 50`;
  for (const row of rows) {
    await count(row).catch((error) => logger.warn({ err: error, matchId: row.match_id }, 'Ranked finish could not be counted for rewards'));
  }
}

/**
 * Placement matches left after this ranked result (for the next-goal line); null when placed, unknown, or when only
 * a result still to come stands between the player and their rank (one left early that plays on): nothing to play.
 */
export async function placementLeftFor(userId: string, source: string, ref: string): Promise<number | null> {
  if (!(await rankTablesKnown())) return null;
  const [row] = await sql<Array<{ placement_game_no: number | null; game_key: string; season_id: number }>>`
    SELECT placement_game_no, game_key, season_id FROM rating_changes
    WHERE source = ${source.replace(/^rank:/, '')} AND match_id::text = ${ref} AND rated_user_id = ${userId}`;
  if (!row || row.placement_game_no == null) return null;
  const now = await placementProgress(sql as unknown as TransactionSql, await rankRepo.ownedSeats(undefined, userId), row.game_key, row.season_id, ref);
  const left = PLACEMENT_GAMES - Math.min(PLACEMENT_GAMES, now.settled + now.open);
  return left > 0 ? left : null;
}

let unsubscribe: (() => void) | null = null;
let timer: NodeJS.Timeout | null = null;
let working = false;
const WORKER_MS = 30_000;

/** Readiness (until the tables are known), the activation mark, and the queued finishes. */
async function tick(): Promise<void> {
  if (!config.SEASON3_REWARDS_ENABLED || !(await rewardsReady())) return;
  await sql`
    INSERT INTO reward_activation DEFAULT VALUES
    ON CONFLICT (id) DO UPDATE SET
      activated_at = CASE WHEN reward_activation.heartbeat_at < now() - interval '10 minutes' THEN now() ELSE reward_activation.activated_at END,
      heartbeat_at = now()`;
  await drainPendingFinishes();
}

/** Listens to ranked settlements (in process: the replica that settled tells this module at once) and runs the worker. */
export function startRewards(): void {
  if (unsubscribe) return;
  unsubscribe = rankSettleService.onSettled((settled) => {
    if (settled.noContest || !isRewardsEnabled()) return;
    void countRankedMatch(settled.source, settled.matchId)
      .catch((error) => logger.warn({ err: error, matchId: settled.matchId }, 'Ranked finish could not be counted for rewards'));
  });
  const run = () => {
    if (working) return;
    working = true;
    void tick().catch((error) => logger.warn({ err: error }, 'Rewards worker pass failed')).finally(() => { working = false; });
  };
  run();
  timer = setInterval(run, WORKER_MS);
  timer.unref?.();
}

export function stopRewards(): void {
  unsubscribe?.();
  unsubscribe = null;
  if (timer) clearInterval(timer);
  timer = null;
}
