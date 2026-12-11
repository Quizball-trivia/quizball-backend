import type { Tx } from '../analytics-board.db.js';
import type { TileDef, TileRow } from '../analytics-board.types.js';
import { addDays, georgiaToday } from '../analytics-board.days.js';
import { anonIdExpr, dayStart, eventAccount, realIdentity, type Ctx } from '../analytics-board.sql.js';

/**
 * PostHog tiles that read client/server events, ported onto our own analytics.events (first event 2026-11-30):
 * "Signup & Onboarding" (1650459), "Store" (1650461), "Errors & Stability" (1650462), "Monitoring & Alerts" (2034021),
 * "Freecroco players" (2190531) and the time-on-site tile (2143728).
 * A person is the account an anonymous browser logged in or signed up as (its $identify), else its distinct id.
 * Tiles whose PostHog version filtered test accounts leave out bots, staff, partner and team accounts.
 */

const TRACKING_START = '2026-02-07';
const OWN = 'PostHog history backfilled from 7 Feb 2026 (gap 25–30 Nov) plus our own tracking from 30 Nov 2026.';

/** First day of a range, never before our tracking started: earlier days would read as zero, not as unknown. */
const since = (day: string) => (day < TRACKING_START ? TRACKING_START : day);
const last31 = () => since(addDays(georgiaToday(), -30));
const last7 = () => since(addDays(georgiaToday(), -6));

/**
 * CTE idl: each anonymous browser id and the account it was identified as (posthog-js $identify carries the
 * anonymous id). Web user_id is only "uuid-shaped", so callers join users to know it is an account.
 */
function identifyLinks(tx: Tx, ctx: Ctx, from: string, to: string) {
  const anon = anonIdExpr(tx, 'i', ctx);
  return tx`
    idl AS (
      SELECT DISTINCT ON (${anon}) ${anon} AS anon, i.user_id
        FROM analytics.events i
       WHERE i.event = '$identify' AND i.ts >= ${dayStart(tx, from)} AND i.ts < ${dayStart(tx, to)} + interval '1 day'
         AND i.user_id IS NOT NULL AND ${anon} IS NOT NULL
       ORDER BY ${anon}, i.ts)`;
}

/**
 * CTE pe (after idl): events of the given names on Georgia days [from, to] with their person. Bots and seed fillers are
 * always dropped; real=true also drops staff, partner and team accounts (PostHog "filter out test accounts").
 */
function personEvents(tx: Tx, ctx: Ctx, events: string[], from: string, to: string, real: boolean) {
  return tx`
    pe AS (
      SELECT e.event, e.ts, e.browser, e.props, e.distinct_id,
             coalesce(l.user_id, e.user_id) AS uid, coalesce(l.user_id::text, e.distinct_id) AS person
        FROM analytics.events e
        LEFT JOIN idl l ON l.anon = e.distinct_id
        LEFT JOIN users u ON u.id = ${eventAccount(tx, 'l', 'e')}
       WHERE e.event IN ${tx(events)}
         AND e.ts >= ${dayStart(tx, from)} AND e.ts < ${dayStart(tx, to)} + interval '1 day'
         AND (u.id IS NULL OR ${real ? tx`(${realIdentity(tx, 'u', ctx)})` : tx`NOT u.is_ai AND NOT u.is_seed`}))`;
}

/** Per Georgia day on [from, today]: count of `measure` over pe rows matching `where`. */
function perDay(tx: Tx, ctx: Ctx, event: string, column: string, measure: 'events' | 'persons', real: boolean,
  where = tx``) {
  const t = georgiaToday();
  const f = last31();
  return tx`
    WITH ${identifyLinks(tx, ctx, f, t)}, ${personEvents(tx, ctx, [event], f, t, real)},
    d AS (
      SELECT (pe.ts AT TIME ZONE 'Asia/Tbilisi')::date AS day,
             ${measure === 'events' ? tx`count(*)` : tx`count(DISTINCT pe.person)`} AS n
        FROM pe WHERE true ${where} GROUP BY 1)
    SELECT to_char(g::date, 'YYYY-MM-DD') AS day, coalesce(d.n, 0)::int AS ${tx(column)}
      FROM generate_series(${f}::date, ${t}::date, interval '1 day') g LEFT JOIN d ON d.day = g::date
     ORDER BY g`;
}

/** Per Georgia hour over the last 7 days up to the current hour; test accounts kept, like the PostHog alerts (bots never). */
function perHour(tx: Tx, ctx: Ctx, event: string, measure: 'events' | 'persons', where = tx``) {
  const t = georgiaToday();
  const f = last7();
  return tx`
    WITH ${identifyLinks(tx, ctx, f, t)}, ${personEvents(tx, ctx, [event], f, t, false)},
    h AS (
      SELECT date_trunc('hour', pe.ts AT TIME ZONE 'Asia/Tbilisi') AS hour,
             ${measure === 'events' ? tx`count(*)` : tx`count(DISTINCT pe.person)`} AS n
        FROM pe WHERE true ${where} GROUP BY 1)
    SELECT to_char(g, 'YYYY-MM-DD HH24:00') AS hour, coalesce(h.n, 0)::int AS ${tx(event)}
      FROM generate_series(${f}::date::timestamp, date_trunc('hour', now() AT TIME ZONE 'Asia/Tbilisi'), interval '1 hour') g
      LEFT JOIN h ON h.hour = g
     ORDER BY g`;
}

const FREECROCO = (tx: Tx) => tx`AND pe.props->>'partner_slug' = 'freecroco' AND pe.props->>'partner_environment' = 'production'`;

/** Funnel rows: step label, people who reached it, % of step 1. */
function funnelRows(labels: string[], counts: number[]): TileRow[] {
  const first = counts[0] ?? 0;
  return labels.map((step, i) => ({
    step,
    users: counts[i] ?? 0,
    conversion_pct: first > 0 ? Math.round((1000 * (counts[i] ?? 0)) / first) / 10 : 0,
  }));
}

export const eventsMiscTiles: TileDef[] = [
  // ── Signup & Onboarding (1650459) ──
  {
    id: '8967851', // Onboarding Funnel: Auth → Onboarding → First Match
    note: `${OWN} Step 1 is the auth button tap in the browser, linked to the account it signed in as. Onboarding `
      + 'completed = that account was created within 14 days of the tap (from 10 minutes before it, for visitors '
      + 'whose clock runs fast) and has finished onboarding; first match = a completed match the account played '
      + 'after it was created, within 14 days of the tap. Both come from the database: the browser\'s '
      + 'onboarding_completed and match_completed are not recorded by our tracking.',
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      const [r] = await tx<{ s1: number; s2: number; s3: number }[]>`
        WITH ${identifyLinks(tx, ctx, f, t)}, ${personEvents(tx, ctx, ['auth_started'], f, t, true)},
        acct AS (
          SELECT pe.person, pe.ts AS t1, u.id AS uid, u.created_at AS t2
            FROM pe
            JOIN users u ON u.id = pe.uid AND NOT u.is_guest AND u.onboarding_complete
                        AND u.created_at >= pe.ts - interval '10 minutes' AND u.created_at <= pe.ts + interval '14 days'),
        played AS (
          SELECT DISTINCT a.person FROM acct a
           WHERE EXISTS (SELECT 1 FROM match_players mp JOIN matches m ON m.id = mp.match_id
                          WHERE mp.user_id = a.uid AND NOT m.is_dev AND m.status = 'completed'
                            AND m.started_at >= a.t2 - interval '1 day'
                            AND m.ended_at >= a.t2 AND m.ended_at <= a.t1 + interval '14 days'))
        SELECT (SELECT count(DISTINCT person) FROM pe)::int AS s1,
               (SELECT count(DISTINCT person) FROM acct)::int AS s2,
               (SELECT count(*) FROM played)::int AS s3`;
      return funnelRows(
        ['Auth started (tapped button)', 'Onboarding completed (real new user)', 'First match completed'],
        [r?.s1 ?? 0, r?.s2 ?? 0, r?.s3 ?? 0],
      );
    },
  },
  {
    id: '8967869', // Auth Intent by Method (taps — NOT signups)
    note: `${OWN} People who tapped each sign-in button (auth_started, any mode): the signup_started event this `
      + 'chart used is no longer sent by the web app; auth_started replaced it.',
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH ${identifyLinks(tx, ctx, f, t)}, ${personEvents(tx, ctx, ['auth_started'], f, t, true)}
        SELECT coalesce(pe.props->>'method', 'unknown') AS method, count(DISTINCT pe.person)::int AS users
          FROM pe GROUP BY 1 ORDER BY 2 DESC, 1`;
    },
  },
  {
    id: '9131502', // Signup Success by Browser — in-app browser trap
    note: `${OWN} Last 30 days. Browser = the one of each person's first auth tap. Reached onboarding = the person `
      + 'is an account created in the last 30 days that finished onboarding (from the database; the browser\'s '
      + 'onboarding_completed is not recorded by our tracking). Browsers with fewer than 5 people are left out.',
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = addDays(t, -31);
      return tx`
        WITH ${identifyLinks(tx, ctx, f, t)}, ${personEvents(tx, ctx, ['auth_started'], f, t, false)},
        starters AS (
          SELECT DISTINCT ON (pe.person) pe.person, pe.browser, pe.ts FROM pe
           WHERE pe.ts >= now() - interval '30 days'
           ORDER BY pe.person, pe.ts),
        onboarded AS (
          SELECT u.id::text AS person, u.created_at FROM users u
           WHERE NOT u.is_guest AND u.onboarding_complete AND u.created_at >= now() - interval '30 days')
        SELECT coalesce(s.browser, 'Unknown') AS browser, count(*)::int AS started_auth,
               count(o.person)::int AS reached_onboarding,
               round(100.0 * count(o.person) / count(*), 1)::float AS success_pct
          -- A returning sign-in is not a signup: the account must be created after the tap (10 min web clock slack).
          FROM starters s LEFT JOIN onboarded o ON o.person = s.person AND o.created_at >= s.ts - interval '10 minutes'
         GROUP BY 1 HAVING count(*) >= 5
         ORDER BY 2 DESC, 1`;
    },
  },

  // ── Store (1650461) ──
  {
    id: '8967877', // Store Funnel: Viewed → Modal → Purchased
    note: `${OWN} In order, each step within 1 day of viewing the store. Item purchased is the browser's coin `
      + 'purchase event, as in PostHog.',
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      const [r] = await tx<{ s1: number; s2: number; s3: number }[]>`
        WITH ${identifyLinks(tx, ctx, f, t)},
        ${personEvents(tx, ctx, ['store_viewed', 'purchase_modal_opened', 'item_purchased'], f, t, true)},
        step2 AS (
          SELECT pe.person, pe.event, pe.ts,
                 min(CASE WHEN pe.event = 'purchase_modal_opened' THEN pe.ts END)
                   OVER (PARTITION BY pe.person ORDER BY pe.ts RANGE BETWEEN CURRENT ROW AND interval '1 day' FOLLOWING) AS t2,
                 max(CASE WHEN pe.event = 'item_purchased' THEN pe.ts END)
                   OVER (PARTITION BY pe.person ORDER BY pe.ts RANGE BETWEEN CURRENT ROW AND interval '1 day' FOLLOWING) AS t3
            FROM pe)
        SELECT count(DISTINCT person) FILTER (WHERE event = 'store_viewed')::int AS s1,
               count(DISTINCT person) FILTER (WHERE event = 'store_viewed' AND t2 IS NOT NULL)::int AS s2,
               count(DISTINCT person) FILTER (WHERE event = 'store_viewed' AND t2 IS NOT NULL AND t3 >= t2)::int AS s3
          FROM step2`;
      return funnelRows(['Store viewed', 'Purchase modal opened', 'Item purchased'], [r?.s1 ?? 0, r?.s2 ?? 0, r?.s3 ?? 0]);
    },
  },

  // ── Errors & Stability (1650462) ──
  {
    id: '8967889', // API Errors Over Time
    note: OWN,
    run: (tx, ctx) => perDay(tx, ctx, 'api_error', 'api_error', 'events', true),
  },
  {
    id: '8967892', // API Errors by Endpoint
    note: `${OWN} Last 30 days, the 15 endpoints with the most errors; the rest are summed as Other.`,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH ${identifyLinks(tx, ctx, f, t)}, ${personEvents(tx, ctx, ['api_error'], f, t, true)},
        b AS (
          SELECT coalesce(pe.props->>'endpoint', 'unknown') AS endpoint, count(*) AS n FROM pe GROUP BY 1),
        r AS (SELECT b.*, row_number() OVER (ORDER BY b.n DESC, b.endpoint) AS rk FROM b)
        SELECT CASE WHEN rk <= 15 THEN endpoint ELSE 'Other' END AS endpoint, sum(n)::int AS api_error
          FROM r GROUP BY 1 ORDER BY min(rk)`;
    },
  },
  {
    id: '8967894', // Socket Reconnects
    note: `${OWN} The web app reports a person's first reconnect each hour and samples 1 in 10 after that, as it did for PostHog.`,
    run: (tx, ctx) => perDay(tx, ctx, 'socket_reconnected', 'socket_reconnected', 'events', true),
  },

  // ── Monitoring & Alerts (2034021) ──
  {
    id: '11349677', // MON: Users hitting API errors per hour
    note: `${OWN} Last 7 days by Georgia hour, distinct people.`,
    run: (tx, ctx) => perHour(tx, ctx, 'api_error', 'persons'),
  },
  {
    id: '11349679', // MON: Users with socket failures per hour
    note: `${OWN} Last 7 days by Georgia hour, distinct people.`,
    run: (tx, ctx) => perHour(tx, ctx, 'socket_connection_failed', 'persons'),
  },
  {
    id: '11349681', // MON: Users failing mobile verification per hour
    note: `${OWN} Last 7 days by Georgia hour, distinct people.`,
    run: (tx, ctx) => perHour(tx, ctx, 'mobile_verification_failed', 'persons'),
  },
  {
    id: '11414954', // MON: Users hitting existing_session queue block per day
    note: `${OWN} Distinct players per Georgia day.`,
    run: (tx, ctx) => perDay(tx, ctx, 'ranked_queue_join_ignored', 'ranked_queue_join_ignored', 'persons', false,
      tx`AND pe.props->>'reason' = 'existing_session'`),
  },
  {
    id: '12692213', // MON: Freecroco server calls we refused, per hour
    note: `${OWN} Last 7 days by Georgia hour.`,
    run: (tx, ctx) => perHour(tx, ctx, 'partner_request_refused', 'events',
      tx`${FREECROCO(tx)} AND pe.props->>'caller' = 'machine'
         AND pe.props->>'reason' IN ('ip_not_allowed', 'unknown_key', 'invalid_request')`),
  },
  {
    id: '12692222', // MON: Freecroco requests we failed, per hour
    note: `${OWN} Last 7 days by Georgia hour.`,
    run: (tx, ctx) => perHour(tx, ctx, 'partner_request_refused', 'events',
      tx`${FREECROCO(tx)} AND pe.props->>'reason' IN ('internal_error', 'maintenance')`),
  },

  // ── Freecroco players (2190531) ──
  {
    id: '12692223', // Freecroco refused and failed requests, by reason
    note: `${OWN} Each server sends at most 10 of these a minute; a burst beyond that is not counted, as in PostHog.`,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      const rows = await tx<{ day: string; key: string; n: number }[]>`
        WITH ${identifyLinks(tx, ctx, f, t)}, ${personEvents(tx, ctx, ['partner_request_refused'], f, t, false)}
        SELECT to_char((pe.ts AT TIME ZONE 'Asia/Tbilisi')::date, 'YYYY-MM-DD') AS day,
               coalesce(pe.props->>'reason', 'unknown') AS key, count(*)::int AS n
          FROM pe WHERE true ${FREECROCO(tx)}
         GROUP BY 1, 2`;
      const totals = new Map<string, number>();
      for (const r of rows) totals.set(r.key, (totals.get(r.key) ?? 0) + r.n);
      const keys = [...totals.keys()].sort((a, b) => totals.get(b)! - totals.get(a)! || a.localeCompare(b));
      if (keys.length === 0) keys.push('Requests');
      const out = new Map<string, TileRow>();
      for (let d = f; d <= t; d = addDays(d, 1)) out.set(d, Object.fromEntries([['day', d], ...keys.map((k) => [k, 0])]));
      for (const r of rows) {
        const row = out.get(r.day);
        if (row) row[r.key] = r.n;
      }
      return [...out.values()];
    },
  },

  // ── Time on site (2143728) ──
  {
    id: '12287525', // Time on site per user per day — median & average
    note: `${OWN} A session runs from its first to its last tracked browser event (page views, game and error `
      + 'events), each capped at 2 hours, summed per browser and Georgia day of the session start. PostHog also '
      + 'saw clicks and page-leave events we do not keep, so sessions read somewhat shorter than PostHog\'s.',
    async run(tx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH s AS (
          SELECT e.session_id, min(e.ts) AS t0, max(e.ts) AS t1,
                 (array_agg(e.distinct_id ORDER BY e.ts DESC))[1] AS distinct_id
            FROM analytics.events e
           WHERE e.source = 'web' AND e.session_id IS NOT NULL
             AND e.ts >= ${dayStart(tx, f)} - interval '1 day' AND e.ts < ${dayStart(tx, t)} + interval '1 day'
           GROUP BY e.session_id
          HAVING min(e.ts) >= ${dayStart(tx, f)}),
        p AS (
          SELECT (s.t0 AT TIME ZONE 'Asia/Tbilisi')::date AS d, s.distinct_id,
                 sum(least(extract(epoch FROM s.t1 - s.t0), 7200)) / 60.0 AS day_min
            FROM s GROUP BY 1, 2)
        SELECT to_char(p.d, 'YYYY-MM-DD') AS d, count(*)::int AS users,
               round((percentile_cont(0.5) WITHIN GROUP (ORDER BY p.day_min))::numeric, 1)::float AS median_min,
               round(avg(p.day_min)::numeric, 1)::float AS avg_min,
               round((percentile_cont(0.9) WITHIN GROUP (ORDER BY p.day_min))::numeric)::float AS p90_min
          FROM p GROUP BY p.d ORDER BY p.d`;
    },
  },
];
