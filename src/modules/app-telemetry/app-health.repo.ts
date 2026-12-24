/** Reads for the CMS "App health" pages. One phone (install) counts as one player: it is known signed in or out. */
import type { Tx } from '../analytics-board/analytics-board.db.js';
import type { GroupsQuery, OverviewQuery, SessionsQuery } from './app-health.schemas.js';
import type { Step } from './app-telemetry.schemas.js';
import type { SeenIn, VersionOf } from './app-telemetry.versions.js';

export const NEW_FOR = '48 hours';
const MAX_SESSION_BATCHES = 1_000;
export const MAX_SESSION_STEPS = 5_000;
export const MAX_SESSION_PROBLEMS = 200;
export const MAX_ALERT_CRASHES = 50;

type Filters = Pick<OverviewQuery, 'platform' | 'version' | 'includeTest'>;

/** Every table here names these columns alike. */
const where = (tx: Tx, q: Filters) => tx`
  ${q.includeTest ? tx`` : tx`AND NOT test`}
  ${q.platform ? tx`AND platform = ${q.platform}` : tx``}
  ${q.version ? tx`AND app_version = ${q.version}` : tx``}`;

const state = (tx: Tx) => tx`
  CASE WHEN COALESCE(g.state, 'open') = 'open' AND COALESCE(g.first_seen, a.first_at) > now() - ${NEW_FOR}::interval THEN 'new'
       ELSE COALESCE(g.state, 'open') END`;

export interface GroupRow {
  fingerprint: string; state: 'new' | 'open' | 'fixed' | 'came_back' | 'ignored'; state_at: Date | null; count: number; players: number;
  first_seen: Date; last_seen: Date; fatal: boolean; kind: string; name: string; message: string; total: number;
}
export interface OccurrenceRow {
  id: string; happened_at: Date; fatal: boolean; name: string; message: string; stack: string; screen: string; trail: Step[];
  info: Record<string, string | number | boolean>; session_id: string | null; session_started_at: Date | null; install: string; user_id: string | null;
  nickname: string | null; platform: string; os: string | null; model: string | null; memory_mb: number | null; graphics: string | null;
  app_version: string; build: string | null; update_id: string | null; test: boolean;
}
export interface SessionDbRow {
  id: string; install: string; user_id: string | null; nickname: string | null; platform: string; os: string | null; model: string | null;
  memory_mb: number | null; app_version: string; build: string | null; update_id: string | null; locale: string | null;
  graphics: string | null; test: boolean; country: string | null; started_at: Date; last_at: Date; screens: number; taps: number;
  dead_taps: number; angry_taps: number; events: number; problems: number; crashed: boolean;
}
export interface FacetRow { fingerprint: string; facet: 'platform' | 'version' | 'phone' | 'screen'; name: string | null; count: number }

export const appHealthRepo = {
  /** Per phone first: count(DISTINCT install) would sort every session of the window. */
  async totals(tx: Tx, from: Date, q: Filters) {
    const [row] = await tx<{ sessions: number; crashed: number; players: number; crashed_players: number; avg_seconds: number | null }[]>`
      SELECT COALESCE(sum(sessions), 0)::int AS sessions, COALESCE(sum(crashed), 0)::int AS crashed, count(*)::int AS players,
             (count(*) FILTER (WHERE crashed > 0))::int AS crashed_players, (sum(seconds) / NULLIF(sum(timed), 0))::float8 AS avg_seconds
        FROM (SELECT count(*) AS sessions, count(*) FILTER (WHERE crashed) AS crashed, count(*) FILTER (WHERE last_seq >= 0) AS timed,
                     sum(extract(epoch FROM last_at - started_at)) FILTER (WHERE last_seq >= 0) AS seconds
                FROM analytics.app_sessions WHERE started_at >= ${from} ${where(tx, q)} GROUP BY install) phones`;
    return row!;
  },

  /** Totals, days and versions in one scan. The versions are those of all sessions, also when one version is chosen. */
  async sessionSummary(tx: Tx, from: Date, q: Filters) {
    const rows = await tx<{ part: 'all' | 'day' | 'version'; name: string | null; sessions: number; crashed: number; players: number; crashed_players: number; avg_seconds: number | null }[]>`
      WITH g AS MATERIALIZED (
        SELECT GROUPING(install, day, app_version) AS part, day, app_version,
               count(*) FILTER (WHERE chosen) AS sessions, count(*) FILTER (WHERE chosen AND crashed) AS crashed,
               count(*) AS any_sessions, count(*) FILTER (WHERE crashed) AS any_crashed,
               count(*) FILTER (WHERE chosen AND last_seq >= 0) AS timed, sum(seconds) FILTER (WHERE chosen AND last_seq >= 0) AS seconds
          FROM (SELECT install, app_version, crashed, last_seq, (started_at AT TIME ZONE 'Asia/Tbilisi')::date AS day,
                       extract(epoch FROM last_at - started_at)::float8 AS seconds,
                       ${q.version ? tx`app_version = ${q.version}` : tx`true`} AS chosen
                  FROM analytics.app_sessions WHERE started_at >= ${from} ${where(tx, { ...q, version: undefined })}) s
         GROUP BY GROUPING SETS ((install), (day), (app_version))
      )
      SELECT 'all' AS part, NULL AS name, COALESCE(sum(sessions), 0)::int AS sessions, COALESCE(sum(crashed), 0)::int AS crashed,
             (count(*) FILTER (WHERE sessions > 0))::int AS players, (count(*) FILTER (WHERE crashed > 0))::int AS crashed_players,
             sum(seconds) / NULLIF(sum(timed), 0)::float8 AS avg_seconds
        FROM g WHERE part = 3
      UNION ALL
      SELECT 'day', to_char(day, 'YYYY-MM-DD'), sessions::int, crashed::int, 0, 0, NULL FROM g WHERE part = 5
      UNION ALL
      (SELECT 'version', app_version, any_sessions::int, any_crashed::int, 0, 0, NULL FROM g WHERE part = 6 ORDER BY any_sessions DESC LIMIT 30)`;
    return {
      totals: rows.find((r) => r.part === 'all')!,
      days: rows.filter((r) => r.part === 'day'),
      versions: rows.filter((r) => r.part === 'version').sort((a, b) => b.sessions - a.sessions),
    };
  },

  /** The versions people have, for the filter: one light scan, where the overview takes four. */
  versions(tx: Tx, from: Date, q: Filters) {
    return tx<{ version: string }[]>`
      SELECT app_version AS version FROM analytics.app_sessions WHERE started_at >= ${from} ${where(tx, { ...q, version: undefined })}
       GROUP BY app_version ORDER BY count(*) DESC, app_version LIMIT 30`;
  },

  problemDays(tx: Tx, from: Date, q: Filters) {
    return tx<{ day: string; kind: string; count: number }[]>`
      SELECT to_char(happened_at AT TIME ZONE 'Asia/Tbilisi', 'YYYY-MM-DD') AS day, kind, count(*)::int AS count
        FROM analytics.app_problems WHERE happened_at >= ${from} ${where(tx, q)} GROUP BY 1, 2`;
  },

  screens(tx: Tx, bucket: 'h' | 'd', from: Date, q: Filters) {
    return tx<{ screen: string; opens: number; problems: number; dead: number; angry: number; requests: number }[]>`
      SELECT screen, COALESCE(sum(n) FILTER (WHERE kind = 's'), 0)::int AS opens, COALESCE(sum(n) FILTER (WHERE kind = 'p'), 0)::int AS problems,
             COALESCE(sum(n) FILTER (WHERE kind = 'd'), 0)::int AS dead, COALESCE(sum(n) FILTER (WHERE kind = 'r'), 0)::int AS angry,
             COALESCE(sum(n) FILTER (WHERE kind = 'n'), 0)::int AS requests
        FROM analytics.app_counts
       WHERE bucket = ${bucket} AND kind = ANY('{s,p,d,r,n}') AND at >= ${from} ${where(tx, q)}
       GROUP BY screen`;
  },

  /** By whole Georgia days only: there is no hourly count of every button. */
  buttons(tx: Tx, from: Date, q: Filters) {
    return tx<{ screen: string; button: string; taps: number }[]>`
      SELECT screen, name AS button, sum(n)::int AS taps
        FROM analytics.app_counts
       WHERE bucket = 'd' AND kind = 't' AND at >= ${from} AND name <> '(area)' ${where(tx, q)}
       GROUP BY screen, name ORDER BY 3 DESC, 1, 2 LIMIT 20`;
  },

  groups(tx: Tx, from: Date, q: GroupsQuery) {
    const wanted = q.state === 'all' ? tx``
      : q.state === 'active' ? tx`WHERE state IN ('new', 'open', 'came_back')` : tx`WHERE state = ${q.state}`;
    return tx<GroupRow[]>`
      WITH a AS (
        SELECT fingerprint, count(*)::int AS count, count(DISTINCT install)::int AS players, min(happened_at) AS first_at,
               max(happened_at) AS last_at, bool_or(fatal) AS fatal
          FROM analytics.app_problems WHERE happened_at >= ${from} ${where(tx, q)}
         GROUP BY fingerprint
      ), s AS (
        SELECT a.*, COALESCE(g.first_seen, a.first_at) AS first_seen, g.state_at, ${state(tx)} AS state
          FROM a LEFT JOIN analytics.app_problem_groups g USING (fingerprint)
      ), page AS (
        SELECT *, count(*) OVER ()::int AS total FROM s ${wanted}
         ORDER BY players DESC, count DESC, fingerprint LIMIT ${q.limit} OFFSET ${q.offset}
      )
      SELECT page.fingerprint, page.state, page.state_at, page.count, page.players, page.first_seen, page.last_at AS last_seen,
             page.fatal, page.total, p.kind, p.name, p.message
        FROM page CROSS JOIN LATERAL (
          SELECT kind, name, message FROM analytics.app_problems
           WHERE fingerprint = page.fingerprint ${q.includeTest ? tx`` : tx`AND NOT test`}
           ORDER BY happened_at DESC LIMIT 1) p
       ORDER BY page.players DESC, page.count DESC, page.fingerprint`;
  },

  group(tx: Tx, fingerprint: string, includeTest: boolean) {
    return tx<GroupRow[]>`
      WITH a AS (
        SELECT fingerprint, count(*)::int AS count, count(DISTINCT install)::int AS players, min(happened_at) AS first_at,
               max(happened_at) AS last_at, bool_or(fatal) AS fatal
          FROM analytics.app_problems WHERE fingerprint = ${fingerprint} ${where(tx, { includeTest })}
         GROUP BY fingerprint
      )
      SELECT a.fingerprint, ${state(tx)} AS state, g.state_at, a.count, a.players, COALESCE(g.first_seen, a.first_at) AS first_seen,
             a.last_at AS last_seen, a.fatal, 1 AS total, p.kind, p.name, p.message
        FROM a LEFT JOIN analytics.app_problem_groups g USING (fingerprint)
        CROSS JOIN LATERAL (
          SELECT kind, name, message FROM analytics.app_problems
           WHERE fingerprint = a.fingerprint ${where(tx, { includeTest })}
           ORDER BY happened_at DESC LIMIT 1) p`;
  },

  facets(tx: Tx, fingerprints: string[], from: Date | null, q: Filters) {
    return tx<FacetRow[]>`
      SELECT fingerprint, CASE WHEN GROUPING(platform) = 0 THEN 'platform' WHEN GROUPING(app_version) = 0 THEN 'version' WHEN GROUPING(model) = 0 THEN 'phone' ELSE 'screen' END AS facet,
             CASE WHEN GROUPING(platform) = 0 THEN platform WHEN GROUPING(app_version) = 0 THEN app_version WHEN GROUPING(model) = 0 THEN model ELSE screen END AS name,
             count(*)::int AS count
        FROM analytics.app_problems
       WHERE fingerprint = ANY(${fingerprints}) ${from ? tx`AND happened_at >= ${from}` : tx``} ${where(tx, q)}
       GROUP BY GROUPING SETS ((fingerprint, platform), (fingerprint, app_version), (fingerprint, model), (fingerprint, screen))
       ORDER BY 4 DESC, 3`;
  },

  groupDays(tx: Tx, fingerprint: string, from: Date, includeTest: boolean) {
    return tx<{ day: string; count: number }[]>`
      SELECT to_char(happened_at AT TIME ZONE 'Asia/Tbilisi', 'YYYY-MM-DD') AS day, count(*)::int AS count
        FROM analytics.app_problems WHERE fingerprint = ${fingerprint} AND happened_at >= ${from} ${where(tx, { includeTest })}
       GROUP BY 1`;
  },

  occurrences(tx: Tx, fingerprint: string, includeTest: boolean) {
    return tx<OccurrenceRow[]>`
      WITH latest AS MATERIALIZED (
        SELECT * FROM analytics.app_problems WHERE fingerprint = ${fingerprint} ${where(tx, { includeTest })}
         ORDER BY happened_at DESC LIMIT 10)
      SELECT p.id, p.happened_at, p.fatal, p.name, p.message, p.stack, p.screen, p.trail, p.info, p.session_id, s.started_at AS session_started_at,
             p.install, p.user_id, u.nickname, p.platform, p.os, p.model, p.memory_mb, p.graphics, p.app_version, p.build, p.update_id, p.test
        FROM latest p LEFT JOIN analytics.app_sessions s ON s.id = p.session_id LEFT JOIN users u ON u.id = p.user_id
       ORDER BY p.happened_at DESC`;
  },

  /**
   * By players, in runs we know: neither a build only our test phones have nor a guess of the system's may hide that the
   * problem is back. Versions apart from updates, which are many; what most phones have comes first, so that the bound
   * drops only what a single phone made up.
   */
  async seenIn(tx: Tx, fingerprint: string): Promise<VersionOf[]> {
    const from = tx`FROM analytics.app_problems WHERE fingerprint = ${fingerprint} AND NOT test AND info->'unmatched' IS DISTINCT FROM 'true'::jsonb`;
    const versions = await tx<VersionOf[]>`
      SELECT platform, app_version, build, NULL::text AS update_id ${from} GROUP BY 1, 2, 3 ORDER BY count(DISTINCT install) DESC LIMIT 5000`;
    const updates = await tx<VersionOf[]>`
      SELECT platform, app_version, NULL::text AS build, update_id ${from} AND update_id IS NOT NULL
       GROUP BY 1, 2, 4 ORDER BY count(DISTINCT install) DESC LIMIT 5000`;
    return [...versions, ...updates];
  },

  /** False when no such problem was ever reported. */
  async setState(tx: Tx, fingerprint: string, next: 'open' | 'fixed' | 'ignored', by: string, fixedIn: SeenIn | null): Promise<boolean> {
    const rows = await tx`
      INSERT INTO analytics.app_problem_groups (fingerprint, first_seen, state, state_at, state_by, fixed_in)
      SELECT ${fingerprint}, first_at, ${next}, now(), ${by}, ${fixedIn ? tx.json(fixedIn as never) : null}::jsonb
        FROM (SELECT min(happened_at) AS first_at FROM analytics.app_problems WHERE fingerprint = ${fingerprint}) p
       WHERE first_at IS NOT NULL
      ON CONFLICT (fingerprint) DO UPDATE SET state = excluded.state, state_at = now(), state_by = excluded.state_by, fixed_in = excluded.fixed_in
      RETURNING fingerprint`;
    return rows.length > 0;
  },

  async userIdsByNickname(tx: Tx, nickname: string): Promise<string[]> {
    const rows = await tx<{ id: string }[]>`SELECT id FROM users WHERE lower(nickname) = lower(${nickname}) LIMIT 5`;
    return rows.map((r) => r.id);
  },

  sessions(tx: Tx, q: SessionsQuery, userIds: string[] | null) {
    return tx<SessionDbRow[]>`
      WITH page AS MATERIALIZED (
        SELECT * FROM analytics.app_sessions
         WHERE true ${where(tx, q)}
           ${userIds ? tx`AND user_id = ANY(${userIds}::uuid[])` : tx``}
           ${q.install ? tx`AND install = ${q.install}` : tx``}
           ${q.problems ? tx`AND problems > 0` : tx``}
           ${q.before ? tx`AND started_at <= ${q.before}::timestamptz AND (started_at, id) < (${q.before}::timestamptz, ${q.beforeId ?? '00000000-0000-0000-0000-000000000000'}::uuid)` : tx``}
         ORDER BY started_at DESC, id DESC LIMIT ${q.limit})
      SELECT page.*, u.nickname FROM page LEFT JOIN users u ON u.id = page.user_id ORDER BY page.started_at DESC, page.id DESC`;
  },

  async session(tx: Tx, id: string): Promise<SessionDbRow | null> {
    const [row] = await tx<SessionDbRow[]>`
      SELECT s.*, u.nickname FROM analytics.app_sessions s LEFT JOIN users u ON u.id = s.user_id WHERE s.id = ${id}`;
    return row ?? null;
  },

  /** The first batches of a session, until they hold the steps that are shown; `cut` tells whether there is more. */
  steps(tx: Tx, id: string) {
    return tx<{ seq: number; steps: Step[]; cut: boolean }[]>`
      WITH b AS (
        SELECT seq, step_count, sum(step_count) OVER (ORDER BY seq) - step_count AS before
          FROM (SELECT seq, step_count FROM analytics.app_steps WHERE session_id = ${id} ORDER BY seq LIMIT ${MAX_SESSION_BATCHES + 1}) f)
      SELECT s.seq, s.steps, (SELECT count(*) > ${MAX_SESSION_BATCHES} OR bool_or(before + step_count > ${MAX_SESSION_STEPS}) FROM b) AS cut
        FROM b JOIN analytics.app_steps s ON s.session_id = ${id} AND s.seq = b.seq
       WHERE b.before < ${MAX_SESSION_STEPS} ORDER BY s.seq LIMIT ${MAX_SESSION_BATCHES}`;
  },

  sessionProblems(tx: Tx, id: string) {
    return tx<{ id: string; fingerprint: string; kind: string; fatal: boolean; name: string; message: string; screen: string; test: boolean; happened_at: Date }[]>`
      SELECT id, fingerprint, kind, fatal, name, message, screen, test, happened_at FROM analytics.app_problems
       WHERE session_id = ${id} ORDER BY happened_at LIMIT ${MAX_SESSION_PROBLEMS + 1}`;
  },

  /** Crashes that are new (or came back) within a week and whose third player was reached in the last day. */
  thirdPlayers(tx: Tx) {
    return tx<{ fingerprint: string; state: string; reached_at: Date; players: number; kind: string; name: string; message: string; screen: string; app_version: string; platforms: string[] }[]>`
      WITH g AS (
        SELECT fingerprint, state, CASE WHEN state = 'came_back' THEN state_at ELSE first_seen END AS since
          FROM analytics.app_problem_groups
         WHERE (state = 'open' AND first_seen >= now() - interval '7 days') OR (state = 'came_back' AND state_at >= now() - interval '7 days')
      ), firsts AS (
        SELECT g.fingerprint, g.state, p.install, min(p.platform) AS platform, min(p.received_at) AS at
          FROM g JOIN analytics.app_problems p ON p.fingerprint = g.fingerprint AND p.fatal AND NOT p.test
            AND (g.state = 'open' OR p.received_at >= g.since)
         GROUP BY 1, 2, 3
      ), ranked AS (
        SELECT *, row_number() OVER w AS n, count(*) OVER (PARTITION BY fingerprint)::int AS players FROM firsts
        WINDOW w AS (PARTITION BY fingerprint ORDER BY at, install)
      )
      SELECT r.fingerprint, r.state, r.at AS reached_at, r.players, p.kind, p.name, p.message, p.screen, p.app_version,
             (SELECT array_agg(DISTINCT f.platform ORDER BY f.platform) FROM firsts f WHERE f.fingerprint = r.fingerprint) AS platforms
        FROM ranked r CROSS JOIN LATERAL (
          SELECT kind, name, message, screen, app_version FROM analytics.app_problems
           WHERE fingerprint = r.fingerprint AND fatal AND NOT test ORDER BY happened_at DESC LIMIT 1) p
       WHERE r.n = 3 AND r.at >= now() - interval '24 hours'
       ORDER BY r.players DESC LIMIT ${MAX_ALERT_CRASHES}`;
  },
};
