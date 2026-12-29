import { config } from '../../core/config.js';
import { readOnly, type ReadPriority } from '../analytics-board/analytics-board.db.js';
import { addDays, georgiaToday, weekStart } from '../analytics-board/analytics-board.days.js';
import {
  anonIdExpr,
  dayStart,
  eligible,
  hasAnonDistinctIdColumn,
  hasTableDerby,
  partnerNewPlayers,
  partnerPlayersTotal,
  plays,
  realIdentity,
  registeredTotal,
  signups,
  tableDerbyDays,
  tableDerbyTotal,
  type Ctx,
} from '../analytics-board/analytics-board.sql.js';
import type { MainNumbersRow, VisitorsEver } from './hq.main-numbers.js';
import type { PosthogAnalytics } from './hq.schemas.js';

export interface RetentionCohortRow {
  cohort_start: string;
  size: number;
  d1: number | string | null;
  d7: number | string | null;
  d30: number | string | null;
}

export interface AnalyticsSnapshotRow {
  generated_at: string;
  timezone: string;
  days: number;
  total_registered_users: number;
  freecroco_users?: number;
  series: { date: string; new_users: number; active_players: number; active_all?: number; matches: number }[];
  /** Registered players only. */
  actives: { dau: number; wau: number; mau: number };
  /** Registered + guests + Freecroco (unified audience.player_days + partner_plays). */
  actives_all?: { dau: number; wau: number; mau: number };
  actives_breakdown?: {
    dau: UnifiedPeriodBreakdown;
    wau: UnifiedPeriodBreakdown;
    mau: UnifiedPeriodBreakdown;
  };
  modes: { mode: string; matches: number }[];
  modes_by_day: { date: string; mode: string; matches: number }[];
  countries: { country: string; players: number; registered: number }[];
}

/**
 * Unified, read-only SQL queries backing HQ Analytics (`Overview > Players`,
 * `Overview > Website`, and `HQ Home Main Numbers`).
 *
 * Every metric uses the exact same `analytics-board.sql.ts` building blocks
 * (`audience.player_days` + Freecroco `partner_plays` + Table Derby
 * `partner_daily_stats` + canonical `registeredTotal()` / `eligible()`) so
 * numbers match `Dashboards > Active Users` to the exact integer — with zero
 * synchronous rollup writes and zero external PostHog Cloud HTTP calls.
 */

function analyticsCtx(hasAnonCol?: boolean): Ctx {
  const internal = (config.ANALYTICS_INTERNAL_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return { internal, hasAnonCol };
}

export interface UnifiedPeriodBreakdown {
  quizball: number;
  members: number;
  guests: number;
  freecroco: number;
}

export interface UnifiedSnapshotRow extends AnalyticsSnapshotRow {
  freecroco_users: number;
  actives_breakdown: {
    dau: UnifiedPeriodBreakdown;
    wau: UnifiedPeriodBreakdown;
    mau: UnifiedPeriodBreakdown;
  };
}

/**
 * Single read-only snapshot powering `/admin/hq/analytics?days=7|30|90`.
 * Scans `plays()` ONCE (deduplicated to `(day, person)`) and derives daily
 * series, DAU/WAU/MAU breakdowns, and country stats from that single snapshot.
 */
export async function unifiedAnalyticsSnapshot(
  days: number,
  priority: ReadPriority = 'interactive',
): Promise<UnifiedSnapshotRow> {
  const today = georgiaToday();
  const seriesFrom = addDays(today, -(days - 1));
  const mauFrom = addDays(today, -29);
  const wauFrom = addDays(today, -6);
  const scanFrom = seriesFrom < mauFrom ? seriesFrom : mauFrom;
  const ctx = analyticsCtx();

  return readOnly(async (tx) => {
    const [row] = await tx<{
      registered: number;
      freecroco: number;
      series: Array<{ date: string; new_users: number; active_players: number; active_all: number }>;
      actives: Array<{ period: 'dau' | 'wau' | 'mau'; total: number; members: number; guests: number; freecroco: number }>;
      countries: Array<{ country: string; players: number; registered: number }>;
    }[]>`
      WITH p AS MATERIALIZED (
        SELECT day, person, max(access)::int AS access
          FROM (${plays(tx, ctx, scanFrom, today)}) raw
         GROUP BY day, person
      ),
      per_day AS (
        SELECT day,
               count(*)::int AS active_all,
               count(*) FILTER (WHERE access >= 2)::int AS active_players
          FROM p
         WHERE day >= ${seriesFrom}::date
         GROUP BY day
      ),
      q_new AS (
        SELECT day, count(*)::int AS n FROM (${signups(tx, ctx, seriesFrom, today)}) s GROUP BY day
      ),
      fc_new AS (
        SELECT day, count(*)::int AS n FROM (${partnerNewPlayers(tx, seriesFrom, today)}) s GROUP BY day
      ),
      per_active AS (
        SELECT 'dau' AS period, person, access FROM p WHERE day = ${today}::date
        UNION ALL
        SELECT 'wau', person, max(access)::int FROM p WHERE day >= ${wauFrom}::date GROUP BY person
        UNION ALL
        SELECT 'mau', person, max(access)::int FROM p WHERE day >= ${mauFrom}::date GROUP BY person
      ),
      real_u AS (
        SELECT u.id, coalesce(nullif(upper(btrim(u.country)), ''), 'unknown') AS country
          FROM users u
         WHERE NOT u.is_guest AND ${eligible(tx, 'u', ctx)}
      ),
      active_u AS (
        SELECT DISTINCT substr(person, 3)::uuid AS user_id
          FROM p
         WHERE day >= ${seriesFrom}::date AND person LIKE 'u:%'
      )
      SELECT (${registeredTotal(tx)})::int AS registered,
             (${partnerPlayersTotal(tx)})::int AS freecroco,
             coalesce((
               SELECT jsonb_agg(row_to_json(x) ORDER BY x.date) FROM (
                 SELECT to_char(d::date, 'YYYY-MM-DD') AS date,
                        (coalesce(q_new.n, 0) + coalesce(fc_new.n, 0))::int AS new_users,
                        coalesce(pd.active_players, 0)::int AS active_players,
                        coalesce(pd.active_all, 0)::int AS active_all
                   FROM generate_series(${seriesFrom}::date, ${today}::date, interval '1 day') d
                   LEFT JOIN per_day pd ON pd.day = d::date
                   LEFT JOIN q_new ON q_new.day = d::date
                   LEFT JOIN fc_new ON fc_new.day = d::date
               ) x
             ), '[]'::jsonb) AS series,
             coalesce((
               SELECT jsonb_agg(row_to_json(x)) FROM (
                 SELECT pr.period,
                        count(pa.person)::int AS total,
                        count(pa.person) FILTER (WHERE pa.access = 2)::int AS members,
                        count(pa.person) FILTER (WHERE pa.access = 1)::int AS guests,
                        count(pa.person) FILTER (WHERE pa.access = 3)::int AS freecroco
                   FROM (VALUES ('dau'), ('wau'), ('mau')) pr(period)
                   LEFT JOIN per_active pa ON pa.period = pr.period
                  GROUP BY pr.period
               ) x
             ), '[]'::jsonb) AS actives,
             coalesce((
               SELECT jsonb_agg(row_to_json(x)) FROM (
                 SELECT ru.country,
                        count(au.user_id)::int AS players,
                        count(*)::int AS registered
                   FROM real_u ru
                   LEFT JOIN active_u au ON au.user_id = ru.id
                  GROUP BY ru.country
               ) x
             ), '[]'::jsonb) AS countries`;

    const activeRows = Array.isArray(row?.actives) ? row.actives : [];
    const seriesRows = Array.isArray(row?.series) ? row.series : [];
    const countryRows = Array.isArray(row?.countries) ? row.countries : [];

    const byPeriod = new Map(activeRows.map((r) => [r.period, r]));
    const pick = (k: 'dau' | 'wau' | 'mau') => {
      const r = byPeriod.get(k);
      const members = Number(r?.members ?? 0);
      const guests = Number(r?.guests ?? 0);
      const freecroco = Number(r?.freecroco ?? 0);
      return { total: Number(r?.total ?? 0), quizball: members + guests, members, guests, freecroco };
    };
    const dau = pick('dau');
    const wau = pick('wau');
    const mau = pick('mau');

    return {
      generated_at: new Date().toISOString(),
      timezone: 'Asia/Tbilisi',
      days,
      total_registered_users: Number(row?.registered ?? 0),
      freecroco_users: Number(row?.freecroco ?? 0),
      series: seriesRows.map((r) => ({
        date: r.date,
        new_users: Number(r.new_users),
        active_players: Number(r.active_players),
        active_all: Number(r.active_all),
        matches: 0,
      })),
      actives: { dau: dau.members + dau.freecroco, wau: wau.members + wau.freecroco, mau: mau.members + mau.freecroco },
      actives_all: { dau: dau.total, wau: wau.total, mau: mau.total },
      actives_breakdown: {
        dau: { quizball: dau.quizball, members: dau.members, guests: dau.guests, freecroco: dau.freecroco },
        wau: { quizball: wau.quizball, members: wau.members, guests: wau.guests, freecroco: wau.freecroco },
        mau: { quizball: mau.quizball, members: mau.members, guests: mau.guests, freecroco: mau.freecroco },
      },
      modes: [],
      modes_by_day: [],
      countries: countryRows.map((c) => ({
        country: c.country,
        players: Number(c.players),
        registered: Number(c.registered),
      })),
    };
  }, { priority });
}

/**
 * Weekly signup cohorts over `audience.player_days` using the `(ident, day)`
 * index directly (includes all play surfaces including Football Draft, and
 * merges pre-signup guest play via `guest_journeys.linked_user_id`).
 *
 * Window definitions match `hq.retention_cohorts`:
 *   d1  = played on signup_day + 1
 *   d7  = played on any day in [signup_day + 7, signup_day + 13]
 *   d30 = played on any day in [signup_day + 30, signup_day + 59]
 */
export async function unifiedRetentionCohorts(
  weeks: number,
  priority: ReadPriority = 'interactive',
): Promise<RetentionCohortRow[]> {
  const today = georgiaToday();
  const thisWeek = weekStart(today);
  const firstCohort = addDays(thisWeek, -7 * (weeks - 1));
  const ctx = analyticsCtx();

  return readOnly(async (tx) => {
    const rows = await tx<RetentionCohortRow[]>`
      WITH cohort_users AS MATERIALIZED (
        SELECT u.id,
               'u:' || u.id::text AS ident,
               (u.created_at AT TIME ZONE 'Asia/Tbilisi')::date AS signup_day,
               date_trunc('week', (u.created_at AT TIME ZONE 'Asia/Tbilisi')::date)::date AS cohort_start
          FROM users u
         WHERE NOT u.is_guest
           AND ${realIdentity(tx, 'u', ctx)}
           AND u.created_at >= ${dayStart(tx, firstCohort)}
           AND u.created_at < ${dayStart(tx, today)} + interval '1 day'
      ),
      cohort_idents AS MATERIALIZED (
        SELECT id, ident, signup_day FROM cohort_users
        UNION ALL
        SELECT cu.id, 'g:' || gj.guest_id::text AS ident, cu.signup_day
          FROM guest_journeys gj
          JOIN cohort_users cu ON cu.id = gj.linked_user_id
      ),
      hits AS (
        SELECT ci.id,
               bool_or(d.day = ci.signup_day + 1) AS hit_d1,
               bool_or(d.day BETWEEN ci.signup_day + 7 AND ci.signup_day + 13) AS hit_d7,
               bool_or(d.day BETWEEN ci.signup_day + 30 AND ci.signup_day + 59) AS hit_d30
          FROM cohort_idents ci
          JOIN audience.player_days d
            ON d.ident = ci.ident
           AND d.day BETWEEN ci.signup_day + 1 AND ci.signup_day + 59
         GROUP BY ci.id
      ),
      agg AS (
        SELECT cu.cohort_start,
               count(*)::int AS size,
               count(*) FILTER (WHERE coalesce(h.hit_d1, false))::int AS n1,
               count(*) FILTER (WHERE coalesce(h.hit_d7, false))::int AS n7,
               count(*) FILTER (WHERE coalesce(h.hit_d30, false))::int AS n30
          FROM cohort_users cu
          LEFT JOIN hits h ON h.id = cu.id
         GROUP BY cu.cohort_start
      )
      SELECT to_char(w::date, 'YYYY-MM-DD') AS cohort_start,
             coalesce(a.size, 0)::int AS size,
             CASE WHEN ${today}::date > w::date + 6 + 1 AND coalesce(a.size, 0) > 0
                  THEN round(a.n1::numeric / a.size, 3)::float8 END AS d1,
             CASE WHEN ${today}::date > w::date + 6 + 13 AND coalesce(a.size, 0) > 0
                  THEN round(a.n7::numeric / a.size, 3)::float8 END AS d7,
             CASE WHEN ${today}::date > w::date + 6 + 59 AND coalesce(a.size, 0) > 0
                  THEN round(a.n30::numeric / a.size, 3)::float8 END AS d30
        FROM generate_series(${firstCohort}::date, ${thisWeek}::date, interval '7 days') w
        LEFT JOIN agg a ON a.cohort_start = w::date
       ORDER BY w DESC`;
    return rows;
  }, { priority });
}

/**
 * First-party website & acquisition analytics directly from `analytics.events`
 * (replaces live PostHog Cloud HogQL HTTP calls).
 *
 * Uses dedicated heap columns (`country`, `referring_domain`, `path`) so Postgres
 * never decompresses `props` JSONB TOAST chunks, scopes `$identify` lookups to
 * anonymous ids actually seen in the window, and computes daily visitors, top
 * countries/referrers/pages, and the visit → signup → first-match funnel from a
 * single `$pageview` scan.
 */
export async function unifiedWebsiteAnalytics(
  days: number,
  priority: ReadPriority = 'interactive',
): Promise<PosthogAnalytics> {
  const today = georgiaToday();
  const from = addDays(today, -(days - 1));

  return readOnly(async (tx) => {
    const hasAnonCol = await hasAnonDistinctIdColumn(tx);
    const ctx = analyticsCtx(hasAnonCol);
    const anonExpr = anonIdExpr(tx, 'i', ctx);
    const identifyWhere = hasAnonCol
      ? tx`i.event = '$identify' AND i.user_id IS NOT NULL AND i.anon_distinct_id IS NOT NULL`
      : tx`i.event = '$identify' AND i.user_id IS NOT NULL AND i.props ? '$anon_distinct_id'`;

    const [agg] = await tx<{
      by_day: Array<{ date: string; visitors: number; pageviews: number }>;
      countries: Array<{ country: string; visitors: number }>;
      referrers: Array<{ source: string; visitors: number }>;
      pages: Array<{ path: string; views: number }>;
      funnel: { visitors: number; signups: number; first_match: number };
    }[]>`
      WITH pv_raw AS MATERIALIZED (
        SELECT e.ts,
               (e.ts AT TIME ZONE 'Asia/Tbilisi')::date AS day,
               e.user_id,
               e.distinct_id,
               coalesce(nullif(upper(btrim(e.country)), ''), 'unknown') AS country,
               CASE
                 WHEN lower(btrim(coalesce(e.referring_domain, ''))) IN ('', '$direct', 'quizball.io', 'www.quizball.io') THEN '$direct'
                 ELSE regexp_replace(lower(btrim(e.referring_domain)), '^www\\.', '')
               END AS source,
               coalesce(nullif(btrim(e.path), ''), '/') AS path
          FROM analytics.events e
         WHERE e.event = '$pageview'
           AND e.host IN ('quizball.io', 'www.quizball.io')
           AND e.ts >= ${dayStart(tx, from)}
           AND e.ts < ${dayStart(tx, today)} + interval '1 day'
      ),
      idl AS MATERIALIZED (
        SELECT DISTINCT ON (${anonExpr}) ${anonExpr} AS anon, i.user_id
          FROM analytics.events i
         WHERE ${identifyWhere}
           AND ${anonExpr} IN (SELECT DISTINCT distinct_id FROM pv_raw)
         ORDER BY ${anonExpr}, i.ts, i.user_id
      ),
      staff_or_bot AS MATERIALIZED (
        SELECT u.id::text AS person
          FROM users u
         WHERE NOT (${realIdentity(tx, 'u', ctx)})
      ),
      pv_eligible AS MATERIALIZED (
        SELECT r.*, coalesce(l.user_id::text, r.user_id::text, r.distinct_id) AS person
          FROM pv_raw r
          LEFT JOIN idl l ON l.anon = r.distinct_id
         WHERE NOT EXISTS (
           SELECT 1 FROM staff_or_bot sb
            WHERE sb.person = coalesce(l.user_id::text, r.user_id::text, r.distinct_id)
         )
      ),
      pv_clean AS MATERIALIZED (
        SELECT r.day,
               r.person,
               r.country,
               r.source,
               count(*)::int AS hits,
               min(r.ts) AS first_ts
          FROM pv_eligible r
         GROUP BY 1, 2, 3, 4
      ),
      day_agg AS (
        SELECT day,
               count(DISTINCT person)::int AS visitors,
               sum(hits)::int AS pageviews
          FROM pv_clean
         GROUP BY day
      ),
      pv_people AS (
        SELECT person, min(first_ts) AS visit_at
          FROM pv_clean
         GROUP BY person
      ),
      funnel_users AS (
        SELECT u.id,
               u.id::text AS person,
               u.created_at,
               (u.created_at AT TIME ZONE 'Asia/Tbilisi')::date AS signup_day
          FROM users u
         WHERE NOT u.is_guest
           AND ${realIdentity(tx, 'u', ctx)}
           AND u.created_at >= ${dayStart(tx, from)}
           AND u.created_at < ${dayStart(tx, today)} + interval '1 day'
      ),
      funnel_played AS (
        SELECT DISTINCT fu.id
          FROM funnel_users fu
          JOIN audience.player_days d
            ON d.ident = 'u:' || fu.id::text
           AND d.day >= fu.signup_day
      )
      SELECT
        coalesce((
          SELECT jsonb_agg(row_to_json(x) ORDER BY x.date) FROM (
            SELECT to_char(d::date, 'YYYY-MM-DD') AS date,
                   coalesce(day_agg.visitors, 0)::int AS visitors,
                   coalesce(day_agg.pageviews, 0)::int AS pageviews
              FROM generate_series(${from}::date, ${today}::date, interval '1 day') d
              LEFT JOIN day_agg ON day_agg.day = d::date
          ) x
        ), '[]'::jsonb) AS by_day,
        coalesce((
          SELECT jsonb_agg(row_to_json(x)) FROM (
            SELECT country, count(DISTINCT person)::int AS visitors
              FROM pv_clean
             GROUP BY country
             ORDER BY visitors DESC, country
             LIMIT 15
          ) x
        ), '[]'::jsonb) AS countries,
        coalesce((
          SELECT jsonb_agg(row_to_json(x)) FROM (
            SELECT source, count(DISTINCT person)::int AS visitors
              FROM pv_clean
             GROUP BY source
             ORDER BY visitors DESC, source
             LIMIT 15
          ) x
        ), '[]'::jsonb) AS referrers,
        coalesce((
          SELECT jsonb_agg(row_to_json(x)) FROM (
            SELECT path, count(*)::int AS views
              FROM pv_eligible
             GROUP BY path
             ORDER BY views DESC, path
             LIMIT 15
          ) x
        ), '[]'::jsonb) AS pages,
        (
          SELECT jsonb_build_object(
            'visitors', count(*)::int,
            'signups', count(*) FILTER (WHERE fu.id IS NOT NULL AND fu.created_at >= pp.visit_at - interval '5 minutes')::int,
            'first_match', count(*) FILTER (WHERE fu.id IS NOT NULL AND fu.created_at >= pp.visit_at - interval '5 minutes' AND fp.id IS NOT NULL)::int
          )
            FROM pv_people pp
            LEFT JOIN funnel_users fu ON fu.person = pp.person
            LEFT JOIN funnel_played fp ON fp.id = fu.id
        ) AS funnel`;

    const byDay = Array.isArray(agg?.by_day) ? agg.by_day : [];
    const countries = Array.isArray(agg?.countries) ? agg.countries : [];
    const referrers = Array.isArray(agg?.referrers) ? agg.referrers : [];
    const pages = Array.isArray(agg?.pages) ? agg.pages : [];
    const funnel = agg?.funnel;
    return {
      connected: true,
      source: 'own',
      visitorsByDay: byDay.map((r) => ({ date: r.date, visitors: Number(r.visitors), pageviews: Number(r.pageviews) })),
      topCountries: countries.map((r) => ({ country: r.country, visitors: Number(r.visitors) })),
      topReferrers: referrers.map((r) => ({ source: r.source, visitors: Number(r.visitors) })),
      topPages: pages.map((r) => ({ path: r.path, views: Number(r.views) })),
      funnel: {
        visitors: Number(funnel?.visitors ?? 0),
        signups: Number(funnel?.signups ?? 0),
        firstMatch: Number(funnel?.first_match ?? 0),
      },
    };
  }, { priority });
}

/**
 * Unified HQ Home main numbers (`GET /admin/hq/analytics/main`).
 * Uses the exact same all-platform definitions as `Overview > Players` and
 * `Dashboards > Active Users`, plus all-time unique visitors from first-party
 * `analytics.events` (including the backfilled PostHog history since Feb 2026).
 */
export async function unifiedMainNumbersData(
  priority: ReadPriority = 'interactive',
): Promise<{ row: MainNumbersRow; todayActive: number; visitors: VisitorsEver | null }> {
  const today = georgiaToday();
  const d30From = addDays(today, -29);
  const d7From = addDays(today, -6);
  const ctx = analyticsCtx();

  const { row, todayActive } = await readOnly(async (tx) => {
    const tdOn = await hasTableDerby(tx);

    const [totals] = await tx<(MainNumbersRow & { dau_today: number })[]>`
      WITH real_u AS MATERIALIZED (
        SELECT u.id, coalesce(nullif(upper(btrim(u.country)), ''), 'unknown') AS country
          FROM users u
         WHERE NOT u.is_guest AND ${eligible(tx, 'u', ctx)}
      ),
      recent_p AS MATERIALIZED (${plays(tx, ctx, d30From, today)}),
      recent_people AS (
        SELECT person, max(day) AS last_day FROM recent_p GROUP BY person
      ),
      ever_people AS (
        SELECT DISTINCT CASE WHEN gj.linked_user_id IS NOT NULL THEN 'u:' || gj.linked_user_id::text ELSE fd.ident END AS person
          FROM audience.ident_first_day fd
          LEFT JOIN guest_journeys gj
            ON gj.guest_id = (CASE WHEN fd.ident ~ '^g:[0-9a-f]{8}-[0-9a-f]{4}-' THEN substr(fd.ident, 3)::uuid END)
        UNION
        SELECT DISTINCT 'p:' || s.player_id::text
          FROM partner_plays s
         WHERE s.partner_slug = 'freecroco' AND s.environment = 'production'
      ),
      ever_users AS (
        SELECT DISTINCT substr(person, 3)::uuid AS user_id FROM ever_people WHERE person LIKE 'u:%'
      ),
      active30_users AS (
        SELECT DISTINCT substr(person, 3)::uuid AS user_id FROM recent_people WHERE person LIKE 'u:%'
      ),
      td AS (${tableDerbyDays(tx, tdOn, today, today)})
      SELECT ((${registeredTotal(tx)}) + (${partnerPlayersTotal(tx)}) + (${tableDerbyTotal(tx, tdOn)}))::int AS registered,
             ((SELECT count(*) FROM ever_people) + (${tableDerbyTotal(tx, tdOn)}))::int AS played,
             ((SELECT count(*) FROM recent_people) + coalesce((SELECT max(active_30d) FROM td), 0))::int AS d30,
             ((SELECT count(*) FROM recent_people WHERE last_day >= ${d7From}::date) + coalesce((SELECT max(active_7d) FROM td), 0))::int AS d7,
             ((SELECT count(*) FROM recent_people WHERE last_day = ${today}::date) + coalesce((SELECT max(active_users) FROM td), 0))::int AS dau_today,
             (SELECT min(first_day)::text FROM audience.ident_first_day) AS since,
             coalesce((
               SELECT jsonb_agg(c) FROM (
                 SELECT ru.country,
                        count(*)::int AS registered,
                        count(eu.user_id)::int AS played,
                        count(au.user_id)::int AS active30
                   FROM real_u ru
                   LEFT JOIN ever_users eu ON eu.user_id = ru.id
                   LEFT JOIN active30_users au ON au.user_id = ru.id
                  GROUP BY ru.country
               ) c
             ), '[]'::jsonb) AS countries`;

    const mainRow: MainNumbersRow = {
      registered: Number(totals?.registered ?? 0),
      played: Number(totals?.played ?? 0),
      d30: Number(totals?.d30 ?? 0),
      d7: Number(totals?.d7 ?? 0),
      since: totals?.since ?? null,
      countries: Array.isArray(totals?.countries) ? totals.countries : [],
    };
    return { row: mainRow, todayActive: Number(totals?.dau_today ?? 0) };
  }, { priority });

  // Run the all-time visitor query in its own read-only transaction so a timeout
  // on analytics.events never aborts or discards the HQ Home totals above.
  let visitors: VisitorsEver | null = null;
  try {
    visitors = await readOnly(async (tx) => {
      const hasAnonCol = await hasAnonDistinctIdColumn(tx);
      const vCtx = analyticsCtx(hasAnonCol);
      const anonExpr = anonIdExpr(tx, 'i', vCtx);
      const identifyWhere = hasAnonCol
        ? tx`i.event = '$identify' AND i.user_id IS NOT NULL AND i.anon_distinct_id IS NOT NULL`
        : tx`i.event = '$identify' AND i.user_id IS NOT NULL AND i.props ? '$anon_distinct_id'`;

      const [v] = await tx<{ n: number; since: string | null }[]>`
        WITH idl AS MATERIALIZED (
          SELECT DISTINCT ON (${anonExpr}) ${anonExpr} AS anon, i.user_id
            FROM analytics.events i
           WHERE ${identifyWhere}
           ORDER BY ${anonExpr}, i.ts
        )
        SELECT count(DISTINCT coalesce(l.user_id::text, e.user_id::text, e.distinct_id))::int AS n,
               (min(e.ts) AT TIME ZONE 'Asia/Tbilisi')::date::text AS since
          FROM analytics.events e
          LEFT JOIN idl l ON l.anon = e.distinct_id
         WHERE e.event = '$pageview'
           AND e.host IN ('quizball.io', 'www.quizball.io')`;
      return v && Number(v.n) > 0 ? { total: Number(v.n), since: v.since, source: 'own' as const } : null;
    }, { priority });
  } catch {
    visitors = null;
  }

  return { row, todayActive, visitors };
}
