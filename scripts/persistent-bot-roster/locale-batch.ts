/**
 * Lifecycle of a localized batch after create-locales.ts:
 *
 *   activate   staged → live: ai_kind 'persistent' + profile 'active'. Refuses until the batch's burn-in is complete.
 *   deactivate live → staged, the kill switch, in two steps: pickers stop choosing the batch at once (profiles
 *              'resting'); the bots turn invisible only once no reservation or running match holds one, because
 *              settlement of a running match must still see its bot as a persistent player. Rerun until it reports
 *              done; its history stays.
 *   rollback   deletes the batch entirely (its burn-in matches, then the users; every other row cascades). Only while
 *              staged, only the receipt's ids, and only if no bot ever met anyone outside the batch.
 *
 *   DATABASE_URL=<target> npx tsx scripts/persistent-bot-roster/locale-batch.ts activate --batch loc-20261206
 *   DATABASE_URL=<target> npx tsx scripts/persistent-bot-roster/locale-batch.ts rollback --receipt out-locales/receipt-<env>-loc-20261206.json
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import postgres from 'postgres';

import type { SqlLike, Tx } from './db-types.js';

const batchMarkerNote = (batch: string) => `persistent-bot-burnin:batch:${batch}`;

interface LocaleReceipt {
  kind: 'locale-roster';
  batch: string;
  count: number;
  userIds: string[];
}

/** Digest of a batch's exact member set; the burn-in marker records it, activation requires the same set. */
export function memberDigest(ids: readonly string[]): string {
  return createHash('sha256').update([...ids].sort().join('\n')).digest('hex');
}

/**
 * Every bot carrying a localized batch's label, locked, checked against the member set its burn-in recorded. The
 * original roster stamps batch labels too but has no localized burn-in marker, so its labels are refused here.
 */
async function lockedBurnedInMembers(tx: Tx, batch: string): Promise<string[]> {
  const ids = (await tx<{ id: string }[]>`
    SELECT u.id FROM users u JOIN synthetic_player_profiles p ON p.user_id = u.id
    WHERE p.schedule->>'batch' = ${batch} ORDER BY u.id FOR UPDATE OF u`).map((r) => r.id);
  if (ids.length === 0) throw new Error(`No bots in batch ${batch}`);
  const [marker] = await tx<{ status: string | null; members: string | null }[]>`
    SELECT params->>'status' AS status, params->>'memberDigest' AS members
    FROM bot_model_params WHERE note = ${batchMarkerNote(batch)}`;
  if (marker?.status !== 'complete') throw new Error(`Batch ${batch} has no completed localized burn-in; refusing (history first, or not a localized batch).`);
  if (marker.members !== memberDigest(ids)) {
    throw new Error(`Batch ${batch} has different members than its burn-in covered; refusing (was a second roster created under this label?).`);
  }
  return ids;
}

export async function activateBatch(sql: SqlLike, batch: string): Promise<number> {
  return (await sql.begin(async (rawTx) => {
    const tx = rawTx as unknown as Tx;
    const ids = await lockedBurnedInMembers(tx, batch);
    // Staged on first activation; a deactivated batch may have members humans met, kept persistent and resting.
    const [{ n }] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM users WHERE id = ANY(${ids}::uuid[]) AND ai_kind NOT IN ('staged', 'persistent')`;
    if (n > 0) throw new Error(`${n} bot(s) of ${batch} are neither staged nor persistent; refusing.`);
    // The unique index compares lower(nickname) only: a player who later took a staged name spelled with a decomposed
    // accent would go live next to a visually identical bot.
    // The LIMIT stays outside the join: inside it, the planner expected an early hit and chose a nested loop that
    // normalized every user once per bot (60 s for 1,700 bots against staging's 20k users; a clean batch has no hit).
    const clashes = await tx<{ bot: string; other: string }[]>`
      WITH bot AS MATERIALIZED (
        SELECT id, nickname, lower(normalize(nickname, NFC)) AS k FROM users WHERE id = ANY(${ids}::uuid[])),
      clash AS MATERIALIZED (
        SELECT b.nickname AS bot, o.nickname AS other FROM bot b
        JOIN users o ON lower(normalize(o.nickname, NFC)) = b.k
        WHERE (o.is_ai = false OR o.ai_kind IN ('persistent', 'staged'))
          AND o.is_deleted = false AND o.deleted_at IS NULL AND o.pending_deletion_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM bot x WHERE x.id = o.id))
      SELECT bot, other FROM clash LIMIT 20`;
    if (clashes.length > 0) {
      throw new Error(`Nickname(s) of ${batch} now look identical to other accounts: ${clashes.map((c) => `${c.bot} ~ ${c.other}`).join(', ')}; rename the bot(s) first.`);
    }
    await tx`UPDATE users SET ai_kind = 'persistent', updated_at = now() WHERE id = ANY(${ids}::uuid[])`;
    // Daily counters are keyed by the bot's day, so a same-day re-activation keeps the quota it already used.
    await tx`UPDATE synthetic_player_profiles SET status = 'active', updated_at = now() WHERE user_id = ANY(${ids}::uuid[])`;
    return ids.length;
  })) as number;
}

export interface DeactivateResult {
  bots: number;
  /** Bots still in a reservation, a running match or a mini-game round; nonzero means "stopped, rerun to finish". */
  busy: number;
  /** Bots no human ever met, staged again (hidden everywhere). */
  hidden: number;
  /** Bots humans played, befriended or saw in a mini-game: they stay visible, resting, like a player who stopped. */
  keptVisible: number;
}

export async function deactivateBatch(
  sql: SqlLike, batch: string, opts: { afterRest?: () => Promise<void> } = {},
): Promise<DeactivateResult> {
  // Rest first and commit. Every way in (a match reservation, a mini-game start, a friend request) checks the bot
  // under the user row lock taken here, so one that won the lock has written its row by the busy check below, and one
  // that waited sees the bot rested.
  await sql.begin(async (rawTx) => {
    const tx = rawTx as unknown as Tx;
    const ids = await lockedBurnedInMembers(tx, batch);
    await tx`UPDATE synthetic_player_profiles SET status = 'resting', updated_at = now() WHERE user_id = ANY(${ids}::uuid[])`;
  });
  await opts.afterRest?.();
  return (await sql.begin(async (rawTx) => {
    const tx = rawTx as unknown as Tx;
    const ids = await lockedBurnedInMembers(tx, batch);
    const [{ live }] = await tx<{ live: number }[]>`
      SELECT count(*)::int AS live FROM synthetic_player_profiles WHERE user_id = ANY(${ids}::uuid[]) AND status <> 'resting'`;
    if (live > 0) throw new Error(`${live} bot(s) of ${batch} were re-activated during deactivation; rerun deactivate.`);
    const [{ busy }] = await tx<{ busy: number }[]>`
      SELECT count(DISTINCT x.id)::int AS busy FROM (
        SELECT r.bot_user_id AS id FROM synthetic_bot_reservations r WHERE r.bot_user_id = ANY(${ids}::uuid[])
        UNION ALL
        SELECT mp.user_id FROM match_players mp JOIN matches m ON m.id = mp.match_id
        WHERE mp.user_id = ANY(${ids}::uuid[]) AND m.status = 'active'
        UNION ALL
        -- A mini-game session the bot is still playing (synthetic-bots/roster pickIdleRosterBots tables).
        SELECT user_id FROM free_kicks_rounds WHERE user_id = ANY(${ids}::uuid[]) AND status = 'active'
        UNION ALL SELECT user_id FROM road_to_goal_rounds WHERE user_id = ANY(${ids}::uuid[]) AND status = 'active'
        UNION ALL SELECT user_id FROM trivia_mines_rounds WHERE user_id = ANY(${ids}::uuid[]) AND status = 'active'
        UNION ALL SELECT user_id FROM squad_spin_rounds WHERE user_id = ANY(${ids}::uuid[]) AND status = 'active'
      ) x`;
    if (busy > 0) return { bots: ids.length, busy, hidden: 0, keptVisible: 0 };
    // Hiding a bot a human has met would leave a nameless opponent in their history and a ghost in their friends.
    await tx`
      UPDATE users u SET ai_kind = 'staged', updated_at = now()
      WHERE u.id = ANY(${ids}::uuid[]) AND u.ai_kind = 'persistent'
        AND NOT EXISTS (SELECT 1 FROM match_players mp JOIN matches m ON m.id = mp.match_id
                        WHERE mp.user_id = u.id AND m.ranked_context->>'burnIn' IS DISTINCT FROM 'true')
        AND NOT EXISTS (SELECT 1 FROM friendships f WHERE u.id IN (f.user_low_id, f.user_high_id))
        AND NOT EXISTS (SELECT 1 FROM friend_requests fr WHERE u.id IN (fr.sender_user_id, fr.receiver_user_id))
        AND NOT EXISTS (SELECT 1 FROM free_kicks_rounds r WHERE r.user_id = u.id)
        AND NOT EXISTS (SELECT 1 FROM road_to_goal_rounds r WHERE r.user_id = u.id)
        AND NOT EXISTS (SELECT 1 FROM trivia_mines_rounds r WHERE r.user_id = u.id)
        AND NOT EXISTS (SELECT 1 FROM squad_spin_rounds r WHERE r.user_id = u.id)`;
    const [{ n: hidden }] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM users WHERE id = ANY(${ids}::uuid[]) AND ai_kind = 'staged'`;
    return { bots: ids.length, busy: 0, hidden, keptVisible: ids.length - hidden };
  })) as DeactivateResult;
}

export async function rollbackBatch(sql: SqlLike, receipt: LocaleReceipt): Promise<{ users: number; matches: number }> {
  if (receipt.kind !== 'locale-roster' || receipt.userIds.length !== receipt.count || receipt.count === 0) {
    throw new Error('Not a locale-roster receipt');
  }
  return (await sql.begin(async (rawTx) => {
    const tx = rawTx as unknown as Tx;
    const ids = receipt.userIds;
    // Waiting on a row someone else holds means the batch is in use: fail fast rather than hold the locks taken so far.
    await tx.unsafe(`SET LOCAL lock_timeout = '10s'`);
    // The batch marker is shared by every member, so only the whole batch may go: a partial receipt would clear it
    // for the bots left behind.
    // Road to Goal starts lock a commitment, then the user; take the batch's commitments first in that same order.
    await tx`SELECT 1 FROM road_to_goal_commitments WHERE user_id = ANY(${ids}::uuid[]) ORDER BY round_id FOR UPDATE`;
    // Every profile carrying the label, stamped or not, and the member set the burn-in recorded, if it ran.
    const members = (await tx<{ id: string }[]>`
      SELECT u.id FROM users u JOIN synthetic_player_profiles p ON p.user_id = u.id
      WHERE p.schedule->>'batch' = ${receipt.batch} ORDER BY u.id FOR UPDATE OF u`).map((r) => r.id);
    const [marker] = await tx<{ members: string | null }[]>`
      SELECT params->>'memberDigest' AS members FROM bot_model_params WHERE note = ${batchMarkerNote(receipt.batch)}`;
    if (memberDigest(members) !== memberDigest(ids) || (marker?.members && marker.members !== memberDigest(ids))) {
      throw new Error(`Receipt lists ${ids.length} bot(s), batch ${receipt.batch} has ${members.length}; refusing a partial rollback.`);
    }
    const rows = await tx<{ id: string; staged: boolean; batch: string | null; ident: boolean }[]>`
      SELECT u.id, (u.is_ai AND u.ai_kind = 'staged') AS staged, p.schedule->>'batch' AS batch,
             EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = u.id) AS ident
      FROM users u LEFT JOIN synthetic_player_profiles p ON p.user_id = u.id
      WHERE u.id = ANY(${ids}::uuid[]) FOR UPDATE OF u`;
    if (rows.length !== ids.length) throw new Error(`Receipt lists ${ids.length} ids, ${rows.length} exist; wrong environment?`);
    const bad = rows.filter((r) => !r.staged || r.batch !== receipt.batch || r.ident);
    if (bad.length > 0) throw new Error(`${bad.length} id(s) are not identity-free staged bots of ${receipt.batch} (deactivate first).`);
    const foreign = await tx<{ match_id: string }[]>`
      SELECT DISTINCT mp.match_id FROM match_players mp
      WHERE mp.match_id IN (SELECT match_id FROM match_players WHERE user_id = ANY(${ids}::uuid[]))
        AND (mp.user_id <> ALL(${ids}::uuid[])
             OR NOT EXISTS (SELECT 1 FROM matches m WHERE m.id = mp.match_id AND m.ranked_context->>'burnIn' = 'true'))
      LIMIT 5`;
    if (foreign.length > 0) {
      throw new Error(`Batch bots played outside their burn-in (e.g. match ${foreign[0]!.match_id}); refusing to delete real history.`);
    }
    const matchIds = (await tx<{ id: string }[]>`
      SELECT DISTINCT match_id AS id FROM match_players WHERE user_id = ANY(${ids}::uuid[])`).map((r) => r.id);
    // The pooler drops the connection's startup timeout, so the role's default applies, and deleting a burned-in batch
    // runs past it: each deleted user is checked against every table referencing users, several of them unindexed.
    await tx.unsafe(`SET LOCAL statement_timeout = '30min'`);
    if (matchIds.length > 0) {
      await tx`DELETE FROM user_xp_events WHERE source_type = 'match_result' AND source_key = ANY(${matchIds})`;
      await tx`DELETE FROM matches WHERE id = ANY(${matchIds}::uuid[])`;
    }
    // A Road to Goal start refused after its commitment was prepared leaves that commitment behind (locked above); it
    // holds no stake and no round, but it would block deleting the user.
    await tx`DELETE FROM road_to_goal_commitments WHERE user_id = ANY(${ids}::uuid[]) AND status <> 'consumed'`;
    const deleted = await tx`DELETE FROM users WHERE id = ANY(${ids}::uuid[]) RETURNING id`;
    await tx`DELETE FROM bot_model_params WHERE note = ${batchMarkerNote(receipt.batch)}`;
    return { users: deleted.length, matches: matchIds.length };
  })) as { users: number; matches: number };
}

function argVal(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : undefined;
}

async function main() {
  const action = process.argv[2];
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const sql = postgres(databaseUrl, {
    max: 1, prepare: false, onnotice: () => {},
    connection: { application_name: 'roster-locale-batch', statement_timeout: 120_000 },
  }) as unknown as SqlLike;
  try {
    if (action === 'activate' || action === 'deactivate') {
      const batch = argVal('--batch');
      if (!batch) throw new Error('--batch <id> is required');
      if (action === 'activate') {
        process.stdout.write(`activated ${await activateBatch(sql, batch)} bots of ${batch}\n`);
      } else {
        const r = await deactivateBatch(sql, batch);
        process.stdout.write(r.busy === 0
          ? `deactivated ${r.bots} bots of ${batch}: none picked any more; ${r.hidden} hidden, ${r.keptVisible} kept visible (met by players)\n`
          : `stopped picking ${r.bots} bots of ${batch}; ${r.busy} still in a match, reservation or mini-game. Rerun in a few minutes to finish.\n`);
      }
    } else if (action === 'rollback') {
      const receiptPath = argVal('--receipt');
      if (!receiptPath) throw new Error('--receipt <file> is required');
      const r = await rollbackBatch(sql, JSON.parse(readFileSync(receiptPath, 'utf8')) as LocaleReceipt);
      process.stdout.write(`Rolled back: ${r.users} users, ${r.matches} burn-in matches deleted\n`);
    } else {
      throw new Error('usage: locale-batch.ts activate|deactivate --batch <id> | rollback --receipt <file>');
    }
  } finally {
    await (sql as unknown as postgres.Sql).end({ timeout: 5 });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`locale-batch failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
