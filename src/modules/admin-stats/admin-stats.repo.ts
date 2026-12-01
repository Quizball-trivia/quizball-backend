import { sql, withStatementTimeout } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { addDays, tbilisiDay } from '../partner-stats/partner-days.js';

/** All stats run in Asia/Tbilisi days — the convention every Quizball report uses. */
const TZ = 'Asia/Tbilisi';

export interface AnalyticsTotalsRow {
  registered: number;
  playing_guests: number;
  total_users: number;
  guests_played_30d: number;
  guests_converted_30d: number;
}

export interface ActivesRow {
  dau: number;
  wau: number;
  mau: number;
}

export interface DayCountRow {
  day: string;
  count: number;
}

export interface GamesPerDayRow {
  day: string;
  mode: string;
  games: number;
}

export interface CountryRow {
  country: string;
  registered: number;
  guests: number;
  total: number;
}


/** Daily-game run tables sharing the (user_id, guest_id, created_at) shape —
 *  the newer dailies (Buscaminas, Minuto, Pistas, ...) live here. Missing them
 *  undercounted MAU by ~60% (2026-10-31 audit: 5,961 -> 15,493). */
const DUAL_IDENTITY_RUN_TABLES = [
  'ultimo_runs', 'name_chain_runs', 'buscaminas_runs', 'minuto_runs',
  'pistas_runs', 'conexiones_runs', 'dato_falso_runs', 'codenames_runs',
  'tenable_runs', 'football_race_runs', 'darts501_runs', 'draft_runs_budget', 'draft_runs_classic', 'draft_runs_knowledge', 'draft_free_runs', 'grid_daily_runs',
  'shared_player_runs',
] as const;

/** The timeline event type for a daily run table: 'minuto_runs' → 'minuto'. */
export const dailyRunType = (table: (typeof DUAL_IDENTITY_RUN_TABLES)[number]) => table.replace(/_runs$/, '');

/**
 * Person-timeline rows for every daily run table (Ultimo, Name Chain, Minuto,
 * Buscaminas, Pistas, …) — all share (user_id, guest_id, score, done, created_at).
 * Starts with UNION ALL; splice after another branch.
 */
function dailyRunTimeline(column: 'user_id' | 'guest_id', id: string) {
  return DUAL_IDENTITY_RUN_TABLES.reduce(
    (acc, table) => sql`${acc}
        UNION ALL
        SELECT r.created_at, ${dailyRunType(table)}::text, jsonb_build_object('score', r.score, 'done', r.done)
        FROM ${sql(table)} r WHERE ${sql('r.' + column)} = ${id}`,
    sql``,
  );
}

function dualRunIdentityUnions(interval: string) {
  return DUAL_IDENTITY_RUN_TABLES.reduce(
    (acc, table) => sql`${acc}
      UNION ALL
      SELECT coalesce('u:' || r.user_id::text, 'g:' || r.guest_id::text), r.created_at
      FROM ${sql(table)} r
      WHERE r.created_at > now() - ${interval}::interval
        AND (r.user_id IS NULL OR r.user_id IN (SELECT id FROM real_users))
        AND (r.user_id IS NOT NULL OR r.guest_id IS NOT NULL)`,
    sql``,
  );
}

/** A window over play timestamps: the last N days, or explicit Tbilisi dates (inclusive). */
export type PlayRange = { days: number } | { from: string; to: string };

function inRange(column: string, range: PlayRange) {
  return 'days' in range
    ? sql`${sql(column)} > now() - make_interval(days => ${range.days})`
    : sql`${sql(column)} >= (${range.from}::date::timestamp AT TIME ZONE ${TZ})
          AND ${sql(column)} < ((${range.to}::date + 1)::timestamp AT TIME ZONE ${TZ})`;
}

/** Same as inRange, but starting one day earlier (to find games that began before the window). */
function inRangeWidened(column: string, range: PlayRange) {
  return 'days' in range
    ? sql`${sql(column)} > now() - make_interval(days => ${range.days + 1})`
    : sql`${sql(column)} >= ((${range.from}::date - 1)::timestamp AT TIME ZONE ${TZ})
          AND ${sql(column)} < ((${range.to}::date + 1)::timestamp AT TIME ZONE ${TZ})`;
}

function dualRunGameUnions(range: PlayRange) {
  return DUAL_IDENTITY_RUN_TABLES.reduce(
    (acc, table) => sql`${acc}
      UNION ALL
      SELECT r.created_at, 'daily' FROM ${sql(table)} r
      WHERE ${inRange('r.created_at', range)}
        AND (r.user_id IS NULL OR r.user_id IN (SELECT id FROM real_users))
        AND (r.user_id IS NOT NULL OR r.guest_id IS NOT NULL)`,
    sql``,
  );
}

/**
 * Every game played in the range, one row per game with its mode bucket. A
 * match counts once however many humans sat in it.
 */
function gamesInRange(range: PlayRange) {
  return sql`
    WITH real_users AS (
      SELECT id FROM users
      WHERE NOT is_ai AND NOT is_seed AND NOT is_deleted AND NOT is_guest
    )
    SELECT m.started_at AS at,
      CASE
        WHEN m.game_variant = 'football_grid' THEN 'grid'
        WHEN m.game_variant = 'friendly_party_quiz' THEN 'party_quiz'
        WHEN m.mode = 'auction' THEN 'auction'
        WHEN m.mode = 'ranked' THEN 'ranked'
        ELSE 'friendly'
      END AS mode
    FROM matches m
    WHERE m.is_dev = false AND ${inRange('m.started_at', range)}
      AND EXISTS (SELECT 1 FROM match_players mp JOIN real_users ru ON ru.id = mp.user_id
                  WHERE mp.match_id = m.id)
    UNION ALL
    SELECT dc.completed_at, 'daily' FROM daily_challenge_completions dc
    JOIN real_users ru ON ru.id = dc.user_id
    WHERE ${inRange('dc.completed_at', range)}
    UNION ALL
    SELECT gdc.created_at, 'daily' FROM guest_daily_completions gdc
    WHERE ${inRange('gdc.created_at', range)}
    UNION ALL
    SELECT r.created_at, 'squad_spin' FROM squad_spin_rounds r
    JOIN real_users ru ON ru.id = r.user_id WHERE ${inRange('r.created_at', range)}
    UNION ALL
    SELECT r.created_at, 'trivia_mines' FROM trivia_mines_rounds r
    JOIN real_users ru ON ru.id = r.user_id WHERE ${inRange('r.created_at', range)}
    UNION ALL
    SELECT r.created_at, 'free_kicks' FROM free_kicks_rounds r
    JOIN real_users ru ON ru.id = r.user_id WHERE ${inRange('r.created_at', range)}
    UNION ALL
    SELECT r.created_at, 'road_to_goal' FROM road_to_goal_rounds r
    JOIN real_users ru ON ru.id = r.user_id WHERE ${inRange('r.created_at', range)}
    UNION ALL
    SELECT s.created_at, 'guess_the_goal' FROM guess_the_goal_sessions s
    WHERE ${inRange('s.created_at', range)}
      AND (s.user_id IS NULL OR s.user_id IN (SELECT id FROM real_users))
    UNION ALL
    -- Weekend League: wl_answers holds one row per participant per question, so
    -- count each game once — a game is (tournament_id, game_index) — and skip
    -- test tournaments (ორშაბათობა show nights are test tournaments but real play). A game is timed by its FIRST answer overall (a live game
    -- lasts minutes, so scanning one extra day back finds it), then filtered by
    -- that time: a game crossing midnight counts on exactly one day, whatever
    -- window is asked for.
    SELECT wg.at, wg.mode FROM (
      SELECT min(a.created_at) AS at, CASE WHEN bool_or(wt.is_test) THEN 'orshabatoba' ELSE 'weekend_league' END AS mode
      FROM wl_answers a
      JOIN real_users ru ON ru.id = a.user_id
      JOIN wl_tournaments wt ON wt.id = a.tournament_id AND (NOT wt.is_test OR wt.config->>'event_slug' = 'orshabatoba')
      WHERE ${inRangeWidened('a.created_at', range)}
      GROUP BY a.tournament_id, a.game_index
    ) wg
    WHERE ${inRange('wg.at', range)}
    UNION ALL
    -- Duels (Buscaminas / Pistas head-to-head): once per started duel with a real human.
    SELECT dm.started_at, 'duel' FROM duel_matches dm
    WHERE ${inRange('dm.started_at', range)}
      AND EXISTS (SELECT 1 FROM duel_participants dp JOIN real_users ru ON ru.id = dp.user_id
                  WHERE dp.match_id = dm.id)
    UNION ALL
    -- Friend rooms (Aproximado, Codenames, Tenable, …): once per started room
    -- match with an admitted real human, bucketed per room game.
    SELECT rm.started_at, 'room_' || rm.game FROM room_matches rm
    WHERE ${inRange('rm.started_at', range)}
      AND EXISTS (SELECT 1 FROM room_seats rs JOIN real_users ru ON ru.id = rs.user_id
                  WHERE rs.match_id = rm.id AND rs.admitted)
    ${dualRunGameUnions(range)}
  `;
}

/**
 * One identity per real person we can see: registered users pass the real-user
 * filter (no AI, seed, deleted or guest rows); anonymous play counts per guest
 * journey. The union covers every mode that records play with a timestamp.
 * Matches count when at least one real human sat in them (bot opponents are
 * not identities), and dev matches never count.
 */
const PLAY_IDENTITIES = (interval: string) => sql`
  WITH real_users AS (
    SELECT id FROM users
    WHERE NOT is_ai AND NOT is_seed AND NOT is_deleted AND NOT is_guest
  )
  SELECT 'u:' || mp.user_id AS ident, m.started_at AS at
  FROM match_players mp
  JOIN matches m ON m.id = mp.match_id AND m.is_dev = false
  JOIN real_users ru ON ru.id = mp.user_id
  WHERE m.started_at > now() - ${interval}::interval
  UNION ALL
  SELECT 'u:' || dc.user_id, dc.completed_at
  FROM daily_challenge_completions dc
  JOIN real_users ru ON ru.id = dc.user_id
  WHERE dc.completed_at > now() - ${interval}::interval
  UNION ALL
  SELECT 'g:' || gdc.guest_id, gdc.created_at
  FROM guest_daily_completions gdc
  WHERE gdc.created_at > now() - ${interval}::interval
  UNION ALL
  SELECT 'u:' || r.user_id, r.created_at FROM squad_spin_rounds r
  JOIN real_users ru ON ru.id = r.user_id WHERE r.created_at > now() - ${interval}::interval
  UNION ALL
  SELECT 'u:' || r.user_id, r.created_at FROM trivia_mines_rounds r
  JOIN real_users ru ON ru.id = r.user_id WHERE r.created_at > now() - ${interval}::interval
  UNION ALL
  SELECT 'u:' || r.user_id, r.created_at FROM free_kicks_rounds r
  JOIN real_users ru ON ru.id = r.user_id WHERE r.created_at > now() - ${interval}::interval
  UNION ALL
  SELECT 'u:' || r.user_id, r.created_at FROM road_to_goal_rounds r
  JOIN real_users ru ON ru.id = r.user_id WHERE r.created_at > now() - ${interval}::interval
  UNION ALL
  SELECT coalesce('u:' || s.user_id::text, 'g:' || s.guest_id::text), s.created_at
  FROM guess_the_goal_sessions s
  WHERE s.created_at > now() - ${interval}::interval
    AND (s.user_id IS NULL OR s.user_id IN (SELECT id FROM real_users))
    AND (s.user_id IS NOT NULL OR s.guest_id IS NOT NULL)
  UNION ALL
  SELECT 'u:' || a.user_id, a.created_at
  FROM wl_answers a JOIN real_users ru ON ru.id = a.user_id
  JOIN wl_tournaments wt ON wt.id = a.tournament_id AND (NOT wt.is_test OR wt.config->>'event_slug' = 'orshabatoba')
  WHERE a.created_at > now() - ${interval}::interval
  UNION ALL
  SELECT 'u:' || dp.user_id, dm.started_at
  FROM duel_matches dm
  JOIN duel_participants dp ON dp.match_id = dm.id
  JOIN real_users ru ON ru.id = dp.user_id
  WHERE dm.started_at > now() - ${interval}::interval
  UNION ALL
  SELECT 'u:' || rs.user_id, rm.started_at
  FROM room_matches rm
  JOIN room_seats rs ON rs.match_id = rm.id AND rs.admitted
  JOIN real_users ru ON ru.id = rs.user_id
  WHERE rm.started_at > now() - ${interval}::interval
  ${dualRunIdentityUnions(interval)}
`;

// ── hq.games_days rollup ────────────────────────────────────────────────────
// Counting games re-reads every play table (121k matches a month, each checked for a real player), so finished
// days are counted once into hq.games_days and only the last days are recounted, at most once a minute — the same
// pattern as hq.ensure_activity_days. The count is exactly gamesInRange's, so the numbers do not change.
// The rollup never makes a reader fail: when it cannot be brought up to date (another replica holds the lock on a
// window not covered yet, or an error), the reader gets the raw count as before.

const GAMES_FRESH_MS = 60_000;
// A covered rollup is still served while another replica refreshes it, or after a failed refresh, up to this age.
const GAMES_STALE_MAX_MS = 15 * 60_000;
const GAMES_STATEMENT_MS = 30_000;
const GAMES_CHUNK_DAYS = 31;
const GAMES_ROLLUP_MAX_DAYS = 400;
// A day becomes final only once it is two days old and recounted after that, so late rows (a game recorded after
// midnight under the day it started) are always caught; days after complete_through are recounted on every refresh.
const GAMES_FINAL_LAG_DAYS = 2;
const GAMES_LOCK = 'hq.games_days';
// Bumped when the games query changes what it counts; a rollup written under an older version is recounted from
// GAMES_RECOUNT_FROM once, by this code, so a replica still running the old query can never leave old counts final.
// 2: ორშაბათობა show games (from the first show night).
const GAMES_ROLLUP_VERSION = 2;
const GAMES_RECOUNT_FROM = '2026-11-23';

interface GamesRollupState {
  computed_from: string | null; complete_through: string | null; fresh: boolean; recent: boolean; version: number;
}
type GamesRollup = 'ready' | 'stale' | 'unavailable';

async function readGamesState(tx: typeof sql, lock = false): Promise<GamesRollupState> {
  const fresh = `${GAMES_FRESH_MS} milliseconds`;
  const recent = `${GAMES_STALE_MAX_MS} milliseconds`;
  const [st] = lock
    ? await tx<GamesRollupState[]>`
        SELECT computed_from::text, complete_through::text, refreshed_at > now() - ${fresh}::interval AS fresh,
               refreshed_at > now() - ${recent}::interval AS recent, version
          FROM hq.games_rollup_state WHERE id FOR UPDATE`
    : await tx<GamesRollupState[]>`
        SELECT computed_from::text, complete_through::text, refreshed_at > now() - ${fresh}::interval AS fresh,
               refreshed_at > now() - ${recent}::interval AS recent, version
          FROM hq.games_rollup_state WHERE id`;
  return {
    computed_from: st?.computed_from ?? null, complete_through: st?.complete_through ?? null,
    fresh: st?.fresh === true, recent: st?.recent === true, version: Number(st?.version ?? 1),
  };
}

function gamesCovered(st: GamesRollupState, from: string, today: string): boolean {
  return st.version >= GAMES_ROLLUP_VERSION && st.computed_from !== null && st.computed_from <= from
    && st.complete_through !== null && st.complete_through >= addDays(today, -GAMES_FINAL_LAG_DAYS);
}

const minDay = (a: string, b: string) => (a < b ? a : b);
const maxDay = (a: string, b: string) => (a > b ? a : b);

/**
 * One committed step towards covering [from, today]: catch up the newest days (in chunks when the rollup has been
 * idle), then extend backwards in chunks, each in its own short transaction so a slow fill never loses finished work.
 * Returns false when another replica holds the lock.
 */
async function gamesRollupStep(from: string, today: string): Promise<boolean> {
  return withStatementTimeout(async (t) => {
    const tx = t as unknown as typeof sql;
    const [got] = await tx<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext(${GAMES_LOCK})) AS ok`;
    if (!got?.ok) return false;
    const st = await readGamesState(tx, true);
    if (gamesCovered(st, from, today) && st.fresh) return true;
    const recount = async (a: string, b: string) => {
      await tx`DELETE FROM hq.games_days WHERE day BETWEEN ${a}::date AND ${b}::date`;
      await tx`
        INSERT INTO hq.games_days (day, mode, games)
        SELECT (at AT TIME ZONE ${TZ})::date, mode, count(*)::int
          FROM (${gamesInRange({ from: a, to: b })}) games GROUP BY 1, 2`;
    };
    const finalThrough = addDays(today, -GAMES_FINAL_LAG_DAYS);
    const chunkFloor = addDays(today, -(GAMES_CHUNK_DAYS - 1));
    // complete_through and computed_from only ever move forward / backward respectively, so a slow run that started
    // before midnight cannot undo a newer one.
    const recountLatest = async (start: string) => {
      await recount(start, today);
      await tx`
        UPDATE hq.games_rollup_state
           SET computed_from = LEAST(coalesce(computed_from, ${start}::date), ${start}::date),
               complete_through = GREATEST(coalesce(complete_through, ${finalThrough}::date), ${finalThrough}::date),
               refreshed_at = now(), version = ${GAMES_ROLLUP_VERSION}
         WHERE id`;
    };
    // While the version is new, this code (never an old replica) counts every day from GAMES_RECOUNT_FROM: an old
    // replica extending the rollup backwards then only writes days before it, where both queries agree.
    const transition = GAMES_RECOUNT_FROM >= chunkFloor;
    if (st.computed_from === null) {
      const start = maxDay(from, chunkFloor);
      await recountLatest(transition ? minDay(start, GAMES_RECOUNT_FROM) : start);
    } else if (st.version < GAMES_ROLLUP_VERSION) {
      // Counted under an older query: recount from the first day it changes, through today, then mark the new version.
      await recountLatest(transition ? GAMES_RECOUNT_FROM : maxDay(st.computed_from, chunkFloor));
    } else if (!gamesCovered(st, st.computed_from, today) || !st.fresh) {
      const start = maxDay(st.complete_through === null ? finalThrough : addDays(st.complete_through, 1), st.computed_from);
      if (start < chunkFloor) {
        // Idle for weeks: catch up one chunk at a time, oldest first.
        const end = addDays(start, GAMES_CHUNK_DAYS - 1);
        await recount(start, end);
        await tx`
          UPDATE hq.games_rollup_state
             SET complete_through = GREATEST(coalesce(complete_through, ${end}::date), ${minDay(end, finalThrough)}::date)
           WHERE id`;
      } else {
        await recountLatest(minDay(start, addDays(finalThrough, 1)));
      }
    } else {
      const end = addDays(st.computed_from, -1);
      const start = maxDay(from, addDays(st.computed_from, -GAMES_CHUNK_DAYS));
      await recount(start, end);
      await tx`UPDATE hq.games_rollup_state SET computed_from = LEAST(computed_from, ${start}::date) WHERE id`;
    }
    return true;
  }, GAMES_STATEMENT_MS);
}

/** 'ready' = covered and fresh; 'stale' = covered, refreshed in the last 15 min, refresh not possible right now. */
async function settleGamesDays(from: string, today: string): Promise<GamesRollup> {
  const started = Date.now();
  try {
    for (let step = 0; step < Math.ceil(GAMES_ROLLUP_MAX_DAYS / GAMES_CHUNK_DAYS) * 2 + 2; step += 1) {
      const st = await readGamesState(sql);
      if (gamesCovered(st, from, today) && st.fresh) return 'ready';
      if (!(await gamesRollupStep(from, today))) break;
    }
  } catch (err) {
    logger.warn({ err, from }, 'hq.games_days refresh failed; reading what is there or the raw count');
  } finally {
    const ms = Date.now() - started;
    if (ms > 5_000) logger.info({ ms, from }, 'hq.games_days refreshed');
  }
  // Decide on what is committed now, not on what was read before the last attempt.
  const st = await readGamesState(sql).catch(() => null);
  if (!st || !gamesCovered(st, from, today)) return 'unavailable';
  return st.fresh ? 'ready' : st.recent ? 'stale' : 'unavailable';
}

const gamesPerDayRuns = new Map<string, Promise<GamesPerDayRow[]>>();

async function readGamesPerDay(from: string, today: string): Promise<GamesPerDayRow[]> {
  if (from >= addDays(today, -GAMES_ROLLUP_MAX_DAYS) && (await settleGamesDays(from, today)) !== 'unavailable') {
    return sql<GamesPerDayRow[]>`
      SELECT to_char(day, 'YYYY-MM-DD') AS day, mode, games
        FROM hq.games_days WHERE day BETWEEN ${from}::date AND ${today}::date
       ORDER BY 1, 2
    `;
  }
  // The raw count, as before the rollup existed, bounded like the rollup's own statements.
  return withStatementTimeout((t) => {
    const tx = t as unknown as typeof sql;
    return tx<GamesPerDayRow[]>`
      SELECT to_char((at AT TIME ZONE ${TZ})::date, 'YYYY-MM-DD') AS day, mode, count(*)::int AS games
      FROM (${gamesInRange({ from, to: today })}) games GROUP BY 1, 2 ORDER BY 1, 2
    `;
  }, GAMES_STATEMENT_MS * 2);
}

export const adminStatsRepo = {
  /** Registered + played-guest totals with 30d conversion, same definitions as the PostHog tiles. */
  async totals(): Promise<AnalyticsTotalsRow> {
    const [row] = await sql<AnalyticsTotalsRow[]>`
      SELECT
        (SELECT count(*)::int FROM users
          WHERE NOT is_ai AND NOT is_seed AND NOT is_deleted AND NOT is_guest) AS registered,
        (SELECT count(*)::int FROM guest_journeys
          WHERE first_play_at IS NOT NULL AND linked_user_id IS NULL) AS playing_guests,
        (SELECT count(*)::int FROM users
          WHERE NOT is_ai AND NOT is_seed AND NOT is_deleted AND NOT is_guest)
        + (SELECT count(*)::int FROM guest_journeys
          WHERE first_play_at IS NOT NULL AND linked_user_id IS NULL) AS total_users,
        (SELECT count(*)::int FROM guest_journeys
          WHERE created_at > now() - interval '30 days' AND first_play_at IS NOT NULL) AS guests_played_30d,
        (SELECT count(*)::int FROM guest_journeys
          WHERE created_at > now() - interval '30 days' AND first_play_at IS NOT NULL
            AND linked_user_id IS NOT NULL) AS guests_converted_30d
    `;
    return row;
  },

  async actives(): Promise<ActivesRow> {
    const [row] = await sql<ActivesRow[]>`
      SELECT
        count(DISTINCT ident) FILTER (
          WHERE (at AT TIME ZONE ${TZ})::date = (now() AT TIME ZONE ${TZ})::date)::int AS dau,
        count(DISTINCT ident) FILTER (
          WHERE (at AT TIME ZONE ${TZ})::date > (now() AT TIME ZONE ${TZ})::date - 7)::int AS wau,
        count(DISTINCT ident) FILTER (
          WHERE (at AT TIME ZONE ${TZ})::date > (now() AT TIME ZONE ${TZ})::date - 30)::int AS mau
      FROM (${PLAY_IDENTITIES('31 days')}) plays
    `;
    return row;
  },

  /** Distinct active identities per Tbilisi day, for the DAU trend chart: the last `days` Tbilisi days, today included. */
  async dauSeries(days: number): Promise<DayCountRow[]> {
    return sql<DayCountRow[]>`
      SELECT to_char((at AT TIME ZONE ${TZ})::date, 'YYYY-MM-DD') AS day,
             count(DISTINCT ident)::int AS count
      FROM (${PLAY_IDENTITIES(`${days + 1} days`)}) plays
      WHERE (at AT TIME ZONE ${TZ})::date > (now() AT TIME ZONE ${TZ})::date - ${days}::int
      GROUP BY 1 ORDER BY 1
    `;
  },

  async signupsPerDay(days: number): Promise<DayCountRow[]> {
    return sql<DayCountRow[]>`
      SELECT to_char((created_at AT TIME ZONE ${TZ})::date, 'YYYY-MM-DD') AS day, count(*)::int AS count
      FROM users
      WHERE NOT is_ai AND NOT is_seed AND NOT is_deleted AND NOT is_guest
        AND created_at >= (((now() AT TIME ZONE ${TZ})::date - ${days}::int + 1)::timestamp AT TIME ZONE ${TZ})
      GROUP BY 1 ORDER BY 1
    `;
  },

  /** Games played per Tbilisi day per mode. A match counts once however many humans sat in it. */
  /**
   * Games per Tbilisi day and mode for today and the days-1 before it (whole days), from the hq.games_days rollup.
   * Concurrent callers for the same window share one read.
   */
  gamesPerDay(days: number): Promise<GamesPerDayRow[]> {
    const today = tbilisiDay(new Date());
    const from = addDays(today, -(days - 1));
    const key = `${from}:${today}`;
    const running = gamesPerDayRuns.get(key);
    if (running) return running;
    const run = readGamesPerDay(from, today).finally(() => gamesPerDayRuns.delete(key));
    gamesPerDayRuns.set(key, run);
    return run;
  },

  /** Total games (same definition as gamesPerDay) between two Tbilisi dates, inclusive. */
  async gamesBetween(from: string, to: string): Promise<number> {
    const [row] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM (${gamesInRange({ from, to })}) games
    `;
    return row?.n ?? 0;
  },

  /** Registered + unconverted playing guests by country; converters count once as registered. */
  async countries(limit: number): Promise<CountryRow[]> {
    return sql<CountryRow[]>`
      WITH registered AS (
        SELECT coalesce(nullif(country, ''), 'unknown') AS country, count(*)::int AS n
        FROM users WHERE NOT is_ai AND NOT is_seed AND NOT is_deleted AND NOT is_guest
        GROUP BY 1
      ), guests AS (
        SELECT coalesce(nullif(country, ''), 'unknown') AS country, count(*)::int AS n
        FROM guest_journeys WHERE first_play_at IS NOT NULL AND linked_user_id IS NULL
        GROUP BY 1
      )
      SELECT coalesce(r.country, g.country) AS country,
             coalesce(r.n, 0) AS registered, coalesce(g.n, 0) AS guests,
             coalesce(r.n, 0) + coalesce(g.n, 0) AS total
      FROM registered r FULL OUTER JOIN guests g USING (country)
      ORDER BY total DESC
      LIMIT ${limit}
    `;
  },
};

export interface PersonRow {
  id: string;
  kind: 'registered' | 'guest';
  nickname: string | null;
  email: string | null;
  country: string | null;
  created_at: string;
  coins: number | null;
  converted: boolean;
}

export interface ActivityRow {
  at: string;
  type: string;
  meta: Record<string, unknown>;
}

export const adminPersonsRepo = {
  async listRegistered(search: string | null, limit: number, offset: number): Promise<PersonRow[]> {
    return sql<PersonRow[]>`
      SELECT u.id::text AS id, 'registered' AS kind, u.nickname, u.email, u.country,
             u.created_at, u.coins, false AS converted
      FROM users u
      WHERE NOT u.is_ai AND NOT u.is_seed AND NOT u.is_deleted AND NOT u.is_guest
        AND (${search}::text IS NULL
          OR u.nickname ILIKE '%' || ${search} || '%'
          OR u.email ILIKE '%' || ${search} || '%'
          OR u.id::text = ${search})
      ORDER BY u.created_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `;
  },

  async listGuests(search: string | null, limit: number, offset: number): Promise<PersonRow[]> {
    return sql<PersonRow[]>`
      SELECT g.guest_id::text AS id, 'guest' AS kind, NULL AS nickname, NULL AS email,
             coalesce(nullif(g.country, ''), NULL) AS country, g.created_at,
             NULL::int AS coins, (g.linked_user_id IS NOT NULL) AS converted
      FROM guest_journeys g
      WHERE g.first_play_at IS NOT NULL
        AND (${search}::text IS NULL OR g.guest_id::text = ${search})
      ORDER BY g.created_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `;
  },

  /** A registered player's activity, newest first — the DB-truth "journey". */
  async registeredActivity(userId: string, limit: number): Promise<ActivityRow[]> {
    return sql<ActivityRow[]>`
      SELECT at, type, meta FROM (
        SELECT u.created_at AS at, 'account_created' AS type,
               jsonb_build_object('country', u.country) AS meta
        FROM users u WHERE u.id = ${userId}
        UNION ALL
        SELECT m.started_at, 'match', jsonb_build_object(
          'mode', m.mode, 'variant', m.game_variant,
          'placement', mp.placement, 'points', mp.total_points)
        FROM match_players mp JOIN matches m ON m.id = mp.match_id
        WHERE mp.user_id = ${userId} AND m.is_dev = false
        UNION ALL
        SELECT dc.completed_at, 'daily_challenge', jsonb_build_object(
          'challenge', dc.challenge_type, 'score', dc.score, 'coins', dc.coins_awarded)
        FROM daily_challenge_completions dc WHERE dc.user_id = ${userId}
        UNION ALL
        SELECT r.created_at, 'squad_spin', jsonb_build_object(
          'stake', r.stake_coins, 'payout', r.payout_coins, 'status', r.status)
        FROM squad_spin_rounds r WHERE r.user_id = ${userId}
        UNION ALL
        SELECT r.created_at, 'trivia_mines', jsonb_build_object(
          'stake', r.stake_coins, 'payout', r.payout_coins, 'status', r.status)
        FROM trivia_mines_rounds r WHERE r.user_id = ${userId}
        UNION ALL
        SELECT r.created_at, 'free_kicks', jsonb_build_object(
          'stake', r.stake_coins, 'payout', r.payout_coins, 'status', r.status)
        FROM free_kicks_rounds r WHERE r.user_id = ${userId}
        UNION ALL
        SELECT r.created_at, 'road_to_goal', jsonb_build_object(
          'stake', r.stake_coins, 'payout', r.payout_coins, 'status', r.status)
        FROM road_to_goal_rounds r WHERE r.user_id = ${userId}
        UNION ALL
        SELECT s.created_at, 'guess_the_goal', jsonb_build_object(
          'points', s.points, 'correct', s.guess_correct)
        FROM guess_the_goal_sessions s WHERE s.user_id = ${userId}
        ${dailyRunTimeline('user_id', userId)}
        UNION ALL
        -- Weekend League: one entry per game played (non-test tournaments and ორშაბათობა shows), at its first answer.
        SELECT min(a.created_at), CASE WHEN bool_or(wt.is_test) THEN 'orshabatoba' ELSE 'weekend_league' END, jsonb_build_object(
          'tournament_id', a.tournament_id, 'game', a.game_index,
          'answers', count(*), 'correct', count(*) FILTER (WHERE a.correct), 'points', sum(a.points))
        FROM wl_answers a
        JOIN wl_tournaments wt ON wt.id = a.tournament_id AND (NOT wt.is_test OR wt.config->>'event_slug' = 'orshabatoba')
        WHERE a.user_id = ${userId}
        GROUP BY a.tournament_id, a.game_index
        UNION ALL
        SELECT dm.started_at, 'duel', jsonb_build_object(
          'game', dm.game, 'outcome', dp.outcome, 'score', dp.score)
        FROM duel_participants dp JOIN duel_matches dm ON dm.id = dp.match_id
        WHERE dp.user_id = ${userId} AND dm.started_at IS NOT NULL
        UNION ALL
        SELECT rm.started_at, 'room', jsonb_build_object(
          'game', rm.game, 'place', rs.place, 'points', rs.points)
        FROM room_seats rs JOIN room_matches rm ON rm.id = rs.match_id
        WHERE rs.user_id = ${userId} AND rs.admitted AND rm.started_at IS NOT NULL
        UNION ALL
        SELECT l.created_at, 'coins', jsonb_build_object(
          -- coins_delta is truncated to whole coins; the minor-unit delta keeps fractions (25.75).
          'event', l.event_type, 'delta', coalesce(l.coins_delta_minor / 100.0, l.coins_delta), 'reason', l.reason)
        FROM store_transaction_logs l WHERE l.user_id = ${userId} AND l.outcome = 'success'
      ) activity
      ORDER BY at DESC
      LIMIT ${limit}
    `;
  },

  /** A guest journey's activity from the guest-side tables. */
  async guestActivity(guestId: string, limit: number): Promise<ActivityRow[]> {
    return sql<ActivityRow[]>`
      SELECT at, type, meta FROM (
        SELECT g.created_at AS at, 'guest_journey_started' AS type,
               jsonb_build_object('country', g.country, 'first_mode', g.first_mode) AS meta
        FROM guest_journeys g WHERE g.guest_id = ${guestId}
        UNION ALL
        SELECT g.linked_at, 'converted_to_account',
               jsonb_build_object('link_type', g.link_type)
        FROM guest_journeys g WHERE g.guest_id = ${guestId} AND g.linked_at IS NOT NULL
        UNION ALL
        SELECT gdc.created_at, 'daily_challenge', jsonb_build_object(
          'challenge', gdc.challenge_type, 'score', gdc.best_score, 'attempts', gdc.attempts)
        FROM guest_daily_completions gdc WHERE gdc.guest_id = ${guestId}
        UNION ALL
        SELECT s.created_at, 'guess_the_goal', jsonb_build_object(
          'points', s.points, 'correct', s.guess_correct)
        FROM guess_the_goal_sessions s WHERE s.guest_id = ${guestId}
        ${dailyRunTimeline('guest_id', guestId)}
        UNION ALL
        -- Matches the guest played under a guest account (friend lobbies), kept after guest cleanup.
        SELECT m.started_at, 'match', jsonb_build_object(
          'mode', m.mode, 'variant', m.game_variant,
          'placement', mp.placement, 'points', mp.total_points)
        FROM match_players mp JOIN matches m ON m.id = mp.match_id
        WHERE m.is_dev = false AND mp.user_id IN (
          SELECT g.guest_user_id FROM guest_journeys g WHERE g.guest_id = ${guestId} AND g.guest_user_id IS NOT NULL
          UNION SELECT ui.user_id FROM user_identities ui WHERE ui.provider = 'guest' AND ui.subject = ${guestId}::text
          UNION SELECT ga.user_id FROM audience.guest_accounts ga WHERE ga.guest_id = ${guestId}::text)
      ) activity
      ORDER BY at DESC
      LIMIT ${limit}
    `;
  },
};
