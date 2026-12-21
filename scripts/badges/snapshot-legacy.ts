/**
 * Freezes the legacy Classics every member is shown as unlocked into legacy_badge_snapshot
 * (docs/season3/BADGES-TITLES-FRAMES-BUILD-PLAN.md §2 M1, rollout R4 step 2). Set-based: one statement for every
 * member, the same rules as achievementsService.listForUser (stored row first, else the metrics of completed matches).
 * Never invents a date: a Classic shown as unlocked without a stored date is kept with original_unlocked_at NULL.
 * Idempotent (ON CONFLICT DO NOTHING). Members only.
 *
 * Run it inside the cutover: after legacy ranked admission is stopped and drained, right before the Season 2 reset
 * (Winning Streak reads ranked_profiles.current_win_streak, which the reset zeroes). Seconds, not hours: the shown rows
 * are computed once in one REPEATABLE READ snapshot into a session temp table, counted from it, written from it in
 * retryable user-id batches, then the destination is reconciled against it (an older lazy capture is kept by
 * ON CONFLICT DO NOTHING and reported if its date or source differs).
 *
 *   npx tsx scripts/badges/snapshot-legacy.ts                          # dry run: counts per Classic
 *   npx tsx scripts/badges/snapshot-legacy.ts --commit [--batch 2000]
 *   npx tsx scripts/badges/snapshot-legacy.ts --verify 300             # compare with listForUser for 300 random members
 * Reads DATABASE_URL (never a :6543 transaction pooler).
 */
import { sql, usesTransactionPooler } from '../../src/db/index.js';
import { ACHIEVEMENT_DEFINITIONS } from '../../src/modules/achievements/achievements.definitions.js';
import { achievementsService } from '../../src/modules/achievements/achievements.service.js';
import { CLASSIC_IDS } from '../../src/modules/badges/badges.definitions.js';

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const KNOWN = new Set(['--commit', '--verify', '--batch']);
for (const a of process.argv.slice(2)) if (a.startsWith('--') && !KNOWN.has(a)) throw new Error(`Unknown flag ${a}`);
const COMMIT = process.argv.includes('--commit');
const wholeArg = (name: string, fallback: number): number => {
  if (!process.argv.includes(name)) return fallback;
  const raw = arg(name);
  const n = Number(raw);
  if (raw === undefined || raw.startsWith('--') || !Number.isInteger(n) || n < 1) throw new Error(`${name} needs a whole number of at least 1`);
  return n;
};
const VERIFY = wholeArg('--verify', 0);
const BATCH = wholeArg('--batch', 2000);
if (COMMIT && VERIFY > 0) throw new Error('--verify only reads; run it without --commit');

const TARGET: Record<string, number> = Object.fromEntries(
  ACHIEVEMENT_DEFINITIONS.filter((d) => (CLASSIC_IDS as readonly string[]).includes(d.id)).map((d) => [d.id, d.target]),
);


/** Every member's shown Classics, as rows (user_id, achievement_id, original_unlocked_at, source). */
type Shown = { user_id: string; achievement_id: string; original_unlocked_at: Date | null; source: 'stored' | 'computed' };

function shownClassics(q: typeof sql, userIds: string[] | null) {
  const ids = [...CLASSIC_IDS];
  const targets = ids.map((id) => TARGET[id]!);
  const only = userIds === null ? q`TRUE` : q`u.id = ANY(${userIds}::uuid[])`;
  return q<Shown[]>`
    WITH members AS (
      SELECT u.id FROM users u
      WHERE NOT (u.is_guest OR u.is_ai OR u.partner_slug IS NOT NULL OR u.is_deleted) AND ${only}
    ),
    um AS (
      SELECT mp.user_id, m.id AS match_id, m.winner_user_id, m.total_questions, mp.correct_answers,
             COALESCE(m.state_payload->>'variant', '') AS variant,
             (COALESCE(mp.goals, 0) > 0 OR COALESCE(mp.penalty_goals, 0) > 0) AS scored
      FROM matches m
      JOIN match_players mp ON mp.match_id = m.id
      JOIN members ON members.id = mp.user_id
      WHERE m.status = 'completed'
    ),
    scorers AS (
      SELECT mp.match_id, count(*) FILTER (WHERE mp.goals > 0 OR mp.penalty_goals > 0) AS n
      FROM match_players mp WHERE mp.match_id IN (SELECT match_id FROM um) GROUP BY mp.match_id
    ),
    metrics AS (
      SELECT um.user_id,
             count(*)::int AS completed,
             (count(*) FILTER (WHERE um.winner_user_id = um.user_id))::int AS wins,
             (count(*) FILTER (WHERE um.winner_user_id = um.user_id AND um.variant = 'friendly_party_quiz'))::int AS party_wins,
             COALESCE(bool_or(um.correct_answers >= um.total_questions), false) AS perfect,
             COALESCE(bool_or(um.winner_user_id = um.user_id AND um.variant <> 'friendly_party_quiz'
                              AND s.n - (CASE WHEN um.scored THEN 1 ELSE 0 END) = 0), false) AS clean
      FROM um JOIN scorers s ON s.match_id = um.match_id
      GROUP BY um.user_id
    ),
    lightning AS (
      SELECT DISTINCT ma.user_id FROM match_answers ma JOIN members ON members.id = ma.user_id
      WHERE ma.is_correct = true AND ma.time_ms <= 2000
    ),
    streak AS (SELECT user_id, current_win_streak FROM ranked_profiles),
    computed AS (
      SELECT mb.id AS user_id, c.id AS achievement_id,
             CASE c.id
               WHEN 'debut_match' THEN LEAST(1, COALESCE(mt.completed, 0))
               WHEN 'hat_trick_hero' THEN CASE WHEN mt.perfect THEN 1 ELSE 0 END
               WHEN 'lightning_counter' THEN CASE WHEN l.user_id IS NOT NULL THEN 1 ELSE 0 END
               WHEN 'clean_sheet' THEN CASE WHEN mt.clean THEN 1 ELSE 0 END
               WHEN 'winning_streak' THEN LEAST(5, GREATEST(0, COALESCE(st.current_win_streak, 0)))
               WHEN 'multiplayer_master' THEN LEAST(10, COALESCE(mt.wins, 0))
               WHEN 'trophy_collector' THEN LEAST(1, COALESCE(mt.party_wins, 0))
             END AS progress,
             c.target
      FROM members mb
      CROSS JOIN unnest(${ids}::text[], ${targets}::int[]) AS c(id, target)
      LEFT JOIN metrics mt ON mt.user_id = mb.id
      LEFT JOIN lightning l ON l.user_id = mb.id
      LEFT JOIN streak st ON st.user_id = mb.id
    )
    SELECT c.user_id, c.achievement_id, ua.unlocked_at AS original_unlocked_at,
           CASE WHEN ua.unlocked_at IS NOT NULL THEN 'stored' ELSE 'computed' END AS source
    FROM computed c
    LEFT JOIN user_achievements ua ON ua.user_id = c.user_id AND ua.achievement_id = c.achievement_id
    WHERE ua.unlocked_at IS NOT NULL
       OR (CASE WHEN c.achievement_id = 'winning_streak' AND ua.unlocked_at IS NULL THEN c.progress
                ELSE GREATEST(COALESCE(ua.progress, 0), c.progress) END) >= c.target`;
}

async function verify(n: number): Promise<void> {
  // Any member, plus the edge cases: streak-only and answer-only members.
  const sample = await sql<Array<{ id: string }>>`
    (SELECT u.id FROM users u WHERE NOT (u.is_guest OR u.is_ai OR u.partner_slug IS NOT NULL OR u.is_deleted) ORDER BY random() LIMIT ${n})
    UNION
    (SELECT rp.user_id FROM ranked_profiles rp JOIN users u ON u.id = rp.user_id
      WHERE rp.current_win_streak >= 5 AND NOT (u.is_guest OR u.is_ai OR u.partner_slug IS NOT NULL OR u.is_deleted) LIMIT 50)`;
  const ids = sample.map((r) => r.id);
  const setRows = (await sql.begin('READ ONLY', (tx) => shownClassics(tx as unknown as typeof sql, ids))) as unknown as Shown[];
  const key = (u: string, a: string, at: Date | null) => `${u}|${a}|${at ? at.toISOString() : '-'}`;
  const fromSql = new Set(setRows.map((r) => key(r.user_id, r.achievement_id, r.original_unlocked_at)));
  const fromService = new Set<string>();
  for (const id of ids) {
    for (const a of await achievementsService.listForUser(id)) {
      if (a.unlocked && (CLASSIC_IDS as readonly string[]).includes(a.id)) fromService.add(key(id, a.id, a.unlockedAt ? new Date(a.unlockedAt) : null));
    }
  }
  const onlySql = [...fromSql].filter((k) => !fromService.has(k));
  const onlyService = [...fromService].filter((k) => !fromSql.has(k));
  console.log(`verify: ${ids.length} members, ${fromService.size} shown Classics; only in SQL ${onlySql.length}, only in listForUser ${onlyService.length}`);
  for (const k of [...onlySql.slice(0, 10).map((k) => `+sql ${k}`), ...onlyService.slice(0, 10).map((k) => `-sql ${k}`)]) console.log(`  ${k}`);
  if (onlySql.length || onlyService.length) process.exitCode = 3;
}

async function main(): Promise<void> {
  if (usesTransactionPooler(process.env.DATABASE_URL ?? '')) throw new Error('Use a direct or session connection, not the :6543 transaction pooler');
  if (VERIFY > 0) {
    await verify(VERIFY);
    return;
  }
  if (!Number.isInteger(BATCH) || BATCH < 1) throw new Error('--batch must be a positive integer');
  const started = Date.now();
  const conn = await sql.reserve();
  try {
    // Computed once, in one consistent snapshot; everything below reads this table.
    await conn`DROP TABLE IF EXISTS pg_temp.frozen_classics`;
    await conn`BEGIN ISOLATION LEVEL REPEATABLE READ`;
    await conn`SET LOCAL statement_timeout = '15min'`;
    await conn`CREATE TEMP TABLE frozen_classics AS ${shownClassics(conn as unknown as typeof sql, null)}`;
    await conn`COMMIT`;
    await conn`CREATE INDEX ON frozen_classics (user_id)`;
    await conn`ANALYZE frozen_classics`;
    const counts = await conn<Array<{ achievement_id: string; source: string; n: number }>>`
      SELECT achievement_id, source, count(*)::int AS n FROM frozen_classics GROUP BY 1, 2 ORDER BY 1, 2`;
    for (const c of counts) console.log(`${c.achievement_id.padEnd(20)} ${c.source.padEnd(9)} ${c.n}`);
    console.log(`computed in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    if (!COMMIT) {
      console.log('Dry run (nothing written). Re-run with --commit.');
      return;
    }
    const users = (await conn<Array<{ user_id: string }>>`SELECT DISTINCT user_id FROM frozen_classics ORDER BY user_id`).map((r) => r.user_id);
    let written = 0;
    for (let i = 0; i < users.length; i += BATCH) {
      const ids = users.slice(i, i + BATCH);
      for (let attempt = 1; ; attempt += 1) {
        try {
          await conn`BEGIN`;
          await conn`SET LOCAL lock_timeout = '3s'`;
          const rows = await conn`
            INSERT INTO legacy_badge_snapshot (user_id, achievement_id, original_unlocked_at, source)
            SELECT user_id, achievement_id, original_unlocked_at, source FROM frozen_classics WHERE user_id = ANY(${ids}::uuid[])
            ON CONFLICT DO NOTHING`;
          await conn`COMMIT`;
          written += rows.count;
          break;
        } catch (error) {
          await conn`ROLLBACK`.catch(() => undefined);
          if (attempt >= 5) throw error;
          console.log(`batch ${i / BATCH + 1}: ${(error as Error).message} — retry ${attempt}`);
          await new Promise((r) => setTimeout(r, 1000 * attempt));
        }
      }
    }
    // Reconcile: every frozen row must be in the destination, with the same date and source.
    const [rec] = await conn<Array<{ missing: number; differs: number }>>`
      SELECT count(*) FILTER (WHERE s.user_id IS NULL)::int AS missing,
             count(*) FILTER (WHERE s.user_id IS NOT NULL AND (s.original_unlocked_at IS DISTINCT FROM f.original_unlocked_at OR s.source <> f.source))::int AS differs
      FROM frozen_classics f
      LEFT JOIN legacy_badge_snapshot s ON s.user_id = f.user_id AND s.achievement_id = f.achievement_id`;
    console.log(`Written ${written} new rows · reconcile: missing ${rec!.missing}, kept earlier capture with a different date/source ${rec!.differs}`);
    console.log(`total ${((Date.now() - started) / 1000).toFixed(1)} s`);
    if (rec!.missing > 0) process.exitCode = 3;
  } finally {
    await conn`DROP TABLE IF EXISTS pg_temp.frozen_classics`.catch(() => undefined);
    conn.release();
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => sql.end({ timeout: 5 }));
