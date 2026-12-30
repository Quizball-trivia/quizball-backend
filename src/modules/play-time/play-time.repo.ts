import type { TransactionSql } from 'postgres';
import { sql } from '../../db/index.js';
import { newGames } from '../games/new-games.js';
import { tierFromRp } from '../ranked/season-rp-formula.js';
import { AUCTION_ESTIMATE_MS, type PlayRow, type RollupRow } from './play-time.rules.js';

/**
 * Reads one member's finished plays from the game tables (every read goes through a per-member index: room_seats,
 * duel_participants, match_players, the run tables' (user_id, day), daily_challenge_attempts, guess_the_goal_sessions)
 * and writes the member's rollup. No scan of other members' rows.
 */

/** The daily / solo run tables sharing (user_id, created_at, completed_at, done); each one's game is its name. */
const RUN_GAME: Readonly<Record<string, string>> = {
  draft_runs_budget: 'draft', draft_runs_classic: 'draft', draft_runs_knowledge: 'draft', draft_free_runs: 'draft', grid_daily_runs: 'football_grid',
};
const runGame = (table: string): string => RUN_GAME[table] ?? table.replace(/_runs$/, '');

const RUN_TABLES = [
  'ultimo_runs', 'name_chain_runs', 'buscaminas_runs', 'minuto_runs', 'pistas_runs', 'conexiones_runs', 'dato_falso_runs',
  'codenames_runs', 'tenable_runs', 'football_race_runs', 'darts501_runs', 'draft_runs_budget', 'draft_runs_classic',
  'draft_runs_knowledge', 'draft_free_runs', 'grid_daily_runs', 'shared_player_runs',
  ...newGames.map((g) => g.runs),
];

let runTables: Promise<string[]> | null = null;
/** The run tables this database has with the needed columns (Draft's per-mode tables are not everywhere). Read once. */
function presentRunTables(): Promise<string[]> {
  runTables ??= sql<Array<{ table_name: string }>>`
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ANY(${[...RUN_TABLES]}::text[])
      AND column_name IN ('user_id', 'created_at', 'completed_at', 'done')
    GROUP BY table_name HAVING count(DISTINCT column_name) = 4`
    .then((rows) => rows.map((r) => r.table_name).sort())
    .catch((error: unknown) => {
      runTables = null;
      throw error;
    });
  return runTables;
}
export const resetPlayTimeRepoForTests = (): void => {
  runTables = null;
};

interface RawPlay {
  game: string | null;
  start_ms: number | null;
  end_ms: number | null;
  walked: boolean;
  outcome: 'win' | 'loss' | 'draw' | null;
  fallback_ms: number | null;
}

const ms = (column: string) => sql.unsafe(`(extract(epoch FROM ${column}) * 1000)::float8`);

type Q = TransactionSql | typeof sql;
const db = (q: Q) => q as typeof sql;

export const playTimeRepo = {
  /** The database clock (rebuilds are fenced by when their read started). */
  async clock(): Promise<Date> {
    const [row] = await sql<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
    return row!.now;
  },

  /**
   * Every finished play of the member that ended at or after `since` (all with null), one row per play: a seat in a
   * room, a duel side, a match player, a run. Read in one read-only transaction with a statement timeout.
   */
  async finishedPlays(userId: string, since: Date | null): Promise<PlayRow[]> {
    const tables = await presentRunTables();
    const from = since ?? new Date(0);
    const runs = tables.map((table) => sql`
      UNION ALL
      SELECT ${runGame(table)}::text, ${ms('r.created_at')}, ${ms('r.completed_at')}, false, NULL::text, NULL::float8
      FROM ${sql(table)} r WHERE r.user_id = ${userId} AND r.done AND r.completed_at >= ${from}`);
    const rows = (await sql.begin('READ ONLY', async (raw: TransactionSql) => {
      const tx = raw as unknown as typeof sql;
      await tx.unsafe(`SET LOCAL statement_timeout = 8000`);
      return tx<RawPlay[]>`
      SELECT game, start_ms, end_ms, walked, outcome, fallback_ms FROM (
        SELECT rm.game AS game, ${ms('COALESCE(rm.started_at, rm.created_at)')} AS start_ms, ${ms('rm.ended_at')} AS end_ms,
          s.walked,
          CASE
            WHEN s.walked THEN 'loss'
            WHEN s.place IS NULL OR s.seats < 2 THEN NULL
            WHEN s.place = 1 AND s.firsts > 1 THEN 'draw'
            WHEN s.place = 1 THEN 'win' ELSE 'loss'
          END AS outcome,
          NULL::float8 AS fallback_ms
        FROM room_seats rs
        JOIN room_matches rm ON rm.id = rs.match_id
        CROSS JOIN LATERAL (
          -- The room's settled standings (place, withdrawn) when it wrote them; else the seats' own place and leave time.
          SELECT
            COALESCE((SELECT (e->>'withdrawn') = 'true' FROM jsonb_array_elements(st.arr) e WHERE e->>'userId' = rs.user_id::text LIMIT 1),
                     rs.left_at IS NOT NULL AND rs.left_at < rm.ended_at - interval '2 seconds') AS walked,
            COALESCE((SELECT CASE WHEN e->>'place' ~ '^[0-9]+$' THEN (e->>'place')::int END FROM jsonb_array_elements(st.arr) e WHERE e->>'userId' = rs.user_id::text LIMIT 1),
                     rs.place) AS place,
            CASE WHEN jsonb_array_length(st.arr) > 0 THEN jsonb_array_length(st.arr)
                 ELSE (SELECT count(*) FROM room_seats x WHERE x.match_id = rm.id AND x.admitted) END AS seats,
            CASE WHEN jsonb_array_length(st.arr) > 0 THEN (SELECT count(*) FROM jsonb_array_elements(st.arr) e WHERE e->>'place' = '1')
                 ELSE (SELECT count(*) FROM room_seats x WHERE x.match_id = rm.id AND x.admitted AND x.place = 1) END AS firsts
          FROM (SELECT CASE WHEN jsonb_typeof(rm.result->'standings') = 'array' THEN rm.result->'standings' ELSE '[]'::jsonb END AS arr) st
        ) s
        WHERE rs.user_id = ${userId} AND rs.admitted AND rm.status = 'completed' AND rm.ended_at >= ${from}
        UNION ALL
        SELECT dm.game, ${ms('COALESCE(dm.started_at, dm.created_at)')}, ${ms('dm.ended_at')},
          CASE WHEN dm.result->>'leftSeat' ~ '^[0-9]+$' THEN (dm.result->>'leftSeat')::int = dp.seat ELSE false END,
          CASE WHEN dp.outcome IN ('win', 'loss', 'draw') THEN dp.outcome END,
          NULL::float8
        FROM duel_participants dp JOIN duel_matches dm ON dm.id = dp.match_id
        WHERE dp.user_id = ${userId} AND dm.status = 'completed' AND dm.ended_at >= ${from}
        UNION ALL
        SELECT CASE WHEN m.mode = 'auction' THEN 'auction' ELSE COALESCE(m.game_variant, m.mode) END,
          ${ms('COALESCE(m.started_at, m.ended_at)')}, ${ms('m.ended_at')},
          -- The side that left: a forfeit decided against it, a dropped Party player, a forfeited Tic Tac Toe.
          CASE
            WHEN m.winner_user_id = mp.user_id THEN false
            WHEN m.state_payload->>'winnerDecisionMethod' = 'forfeit' THEN true
            WHEN m.game_variant = 'friendly_party_quiz' AND jsonb_typeof(m.state_payload->'droppedUserIds') = 'array'
                 AND m.state_payload->'droppedUserIds' ? mp.user_id::text THEN true
            WHEN m.game_variant = 'football_grid' AND EXISTS (
                 SELECT 1 FROM football_grid_matches g WHERE g.match_id = m.id AND g.status IN ('forfeited', 'cancelled')) THEN true
            ELSE false
          END,
          CASE
            WHEN m.winner_user_id = mp.user_id THEN 'win'
            WHEN m.winner_user_id IS NOT NULL THEN 'loss'
            WHEN m.game_variant = 'friendly_party_quiz' AND mp.placement = 1 THEN 'win'
            WHEN m.game_variant = 'friendly_party_quiz' AND mp.placement IS NOT NULL THEN 'loss'
            ELSE 'draw'
          END,
          CASE WHEN m.mode = 'auction' THEN ${AUCTION_ESTIMATE_MS}::float8 END
        FROM match_players mp JOIN matches m ON m.id = mp.match_id
        WHERE mp.user_id = ${userId} AND m.status = 'completed' AND NOT m.is_dev AND m.ended_at >= ${from}
          -- A Tic Tac Toe match cancelled with no winner was not played by either side.
          AND NOT (m.game_variant = 'football_grid' AND m.winner_user_id IS NULL AND EXISTS (
                   SELECT 1 FROM football_grid_matches g WHERE g.match_id = m.id AND g.status = 'cancelled'))
        UNION ALL
        SELECT 'daily_challenges', ${ms('COALESCE(a.first_opened_at, a.created_at)')}, ${ms('a.ended_at')}, false, NULL, NULL
        FROM daily_challenge_attempts a
        WHERE a.user_id = ${userId} AND a.state = 'finished' AND a.ended_at >= ${from}
          AND COALESCE(a.result->>'played', 'true') <> 'false'
        UNION ALL
        -- The main guess is the play (its bonus question is optional and may stay open).
        SELECT 'guess_the_goal', ${ms('s.started_at')}, ${ms('s.guessed_at')}, false, NULL, NULL
        FROM guess_the_goal_sessions s
        WHERE s.user_id = ${userId} AND s.guessed_at IS NOT NULL AND s.state IN ('guessed', 'complete') AND s.guessed_at >= ${from}
        UNION ALL
        -- Weekend League: the events the member entered (exact key probes), each game they answered in.
        SELECT 'weekend_league', ${ms('w.started')}, ${ms('w.ended')}, false,
          CASE WHEN r.rank IS NULL THEN NULL WHEN r.rank = 1 THEN 'win' ELSE 'loss' END, NULL::float8
        FROM wl_tournaments t
        JOIN wl_entries e ON e.tournament_id = t.id AND e.user_id = ${userId}
        JOIN wl_game_participants gp ON gp.tournament_id = t.id AND gp.user_id = ${userId}
        CROSS JOIN LATERAL (
          SELECT min(a.created_at - make_interval(secs => a.elapsed_ms / 1000.0)) AS started, max(a.created_at) AS ended
          FROM wl_answers a WHERE a.tournament_id = t.id AND a.game_index = gp.game_index AND a.user_id = ${userId}
        ) w
        LEFT JOIN wl_game_results r ON r.tournament_id = t.id AND r.game_index = gp.game_index AND r.user_id = ${userId}
        WHERE NOT t.is_test AND w.ended IS NOT NULL AND w.ended >= ${from}
        ${runs}
      ) plays`;
    })) as RawPlay[];
    return rows.flatMap((r): PlayRow[] => {
      if (!r.game || r.end_ms === null || r.start_ms === null) return [];
      return [{
        game: r.game,
        startMs: Number(r.start_ms),
        endMs: Number(r.end_ms),
        walkedOut: r.walked,
        // The side that left lost, whatever its recorded placement.
        outcome: r.walked ? 'loss' : r.outcome,
        ...(r.fallback_ms !== null ? { fixedMs: Number(r.fallback_ms) } : {}),
      }];
    });
  },

  async state(userId: string, q: Q = sql): Promise<{ computed_at: Date; rules_version: number } | null> {
    const [row] = await db(q)<Array<{ computed_at: Date; rules_version: number }>>`
      SELECT computed_at, rules_version FROM user_play_time_state WHERE user_id = ${userId}`;
    return row ?? null;
  },

  /**
   * Replaces the member's rollup from `fromDay` on (every day with null) with `rows`, in one short transaction. Fenced:
   * nothing is written when another rebuild of the member holds the lock, or already wrote from a read that started
   * at or after this one's (`readAt`) under the same rules. Returns whether it wrote.
   */
  async replace(userId: string, rows: readonly RollupRow[], version: number, fromDay: string | null, readAt: Date): Promise<boolean> {
    return (await sql.begin(async (raw: TransactionSql) => {
      const tx = raw as unknown as typeof sql;
      await tx.unsafe(`SET LOCAL statement_timeout = 10000`);
      await tx.unsafe(`SET LOCAL lock_timeout = 2000`);
      const [lock] = await tx<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${`play-time:${userId}`})) AS ok`;
      if (!lock?.ok) return false;
      const held = await playTimeRepo.state(userId, tx);
      // An older server (rolling deploy) never overwrites a rollup built under newer rules.
      if (held && held.rules_version > version) return false;
      if (held && held.rules_version === version && new Date(held.computed_at).getTime() >= readAt.getTime()) return false;
      // A partial rebuild needs the days before it to have been built under the same rules.
      if (fromDay !== null && (!held || held.rules_version !== version)) return false;
      if (fromDay === null) await tx`DELETE FROM user_play_time WHERE user_id = ${userId}`;
      else await tx`DELETE FROM user_play_time WHERE user_id = ${userId} AND day >= ${fromDay}::date`;
      const kept = fromDay === null ? rows : rows.filter((r) => r.day >= fromDay);
      for (let i = 0; i < kept.length; i += 500) {
        const chunk = kept.slice(i, i + 500);
        await tx`
          INSERT INTO user_play_time (user_id, game_key, day, ms, plays, wins, decided, last_at)
          SELECT ${userId}::uuid, g, d::date, m, p, w, dc, to_timestamp(l / 1000.0)
          FROM unnest(${chunk.map((r) => r.game)}::text[], ${chunk.map((r) => r.day)}::text[], ${chunk.map((r) => Math.round(r.ms))}::bigint[],
                      ${chunk.map((r) => r.plays)}::int[], ${chunk.map((r) => r.wins)}::int[], ${chunk.map((r) => r.decided)}::int[],
                      ${chunk.map((r) => r.lastAt)}::float8[]) AS t(g, d, m, p, w, dc, l)`;
      }
      await tx`
        INSERT INTO user_play_time_state (user_id, computed_at, rules_version) VALUES (${userId}, ${readAt}, ${version})
        ON CONFLICT (user_id) DO UPDATE SET computed_at = EXCLUDED.computed_at, rules_version = EXCLUDED.rules_version`;
      return true;
    })) as boolean;
  },

  /** Per game: lifetime and recent counted time, plays, wins, plays with a result, the last play and the first day. */
  async totals(userId: string, recentFrom: string): Promise<Array<{ game_key: string; ms: number; ms_recent: number; plays: number; wins: number; decided: number; last_day: string; first_day: string }>> {
    return sql`
      SELECT game_key, sum(ms)::float8 AS ms, COALESCE(sum(ms) FILTER (WHERE day >= ${recentFrom}::date), 0)::float8 AS ms_recent,
        sum(plays)::int AS plays, sum(wins)::int AS wins, sum(decided)::int AS decided, max(day)::text AS last_day, min(day)::text AS first_day
      FROM user_play_time WHERE user_id = ${userId}
      GROUP BY game_key`;
  },

  /** Best peak per game over every season with placement done (Season 3 ranks); legacy Quiz Match tiers held, archived seasons included. */
  async peaks(userId: string, placementGames: number): Promise<{ ratings: Array<{ game_key: string; peak: number }>; legacyTiers: string[] }> {
    const [ratings, legacy] = await Promise.all([
      sql<Array<{ game_key: string; peak: number }>>`
        SELECT game_key, max(GREATEST(peak_rp, rp))::int AS peak FROM game_ratings
        WHERE subject_id = ${userId} AND subject_kind IN ('user', 'bot') AND placement_played >= ${placementGames}
        GROUP BY game_key`,
      sql<Array<{ tier: string | null; peak: number | null }>>`
        SELECT tier, NULL::int AS peak FROM ranked_profiles WHERE user_id = ${userId} AND placement_status = 'placed'
        UNION ALL
        SELECT tier, NULL FROM ranked_profiles_archive WHERE user_id = ${userId} AND placement_status = 'placed'
        UNION ALL
        SELECT NULL, max(GREATEST(old_rp, new_rp))::int FROM ranked_rp_changes WHERE user_id = ${userId} AND NOT is_placement`,
    ]);
    // This season's highest RP (a tier held before a demotion); past seasons by the tier they ended on.
    const peak = legacy.find((r) => r.peak !== null)?.peak ?? null;
    return { ratings, legacyTiers: [...legacy.flatMap((r) => (r.tier ? [r.tier] : [])), ...(peak !== null ? [tierFromRp(peak)] : [])] };
  },
};
