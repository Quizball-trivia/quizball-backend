import type { Tx } from '../analytics-board.db.js';
import type { TileDef, TileRow } from '../analytics-board.types.js';
import { addDays, georgiaToday } from '../analytics-board.days.js';
import { anonIdExpr, type Ctx, dayStart, eligible, eventAccount, realIdentity, signups } from '../analytics-board.sql.js';
import { orshabatobaEpisode } from '../../weekend-league/orshabatoba-history.js';
import { SHOW_PACK_SLUGS } from '../../weekend-league/show-packs/show-pack.js';

/**
 * PostHog tiles from "Quizball Funnels & Acquisition" (1650459), "Monetization" (1650461), "Reliability" (1650462),
 * "Player Engagement & Session Stats" (1651773), "Active Users" (1711580), "Matches & Game Modes" (2057257),
 * "Guest play → signup → member journey" (2118067) and "Countries & Guest Growth" (2136019).
 * Each reads the business tables where they hold the answer. Browser-only actions (copying an invite, tapping a
 * sign-in button, closing the buy window, a match pausing for a disconnect, page activity) come from our own
 * analytics.events, which starts on 2026-11-30: ranges that use it never start earlier, so a ratio never divides
 * tracked events by a month of database rows.
 */

const TRACKING_START = '2026-02-07';
const OWN = 'PostHog history backfilled from 7 Feb 2026 (gap 25–30 Nov) plus our own tracking from 30 Nov 2026.';
const LAST_31 = 'Last 30 days = today and the 30 Georgia days before it.';

const since = (day: string) => (day < TRACKING_START ? TRACKING_START : day);
const last31 = () => addDays(georgiaToday(), -30);
const tracked31 = () => since(last31());

/** A member's name for the Top 15 tables: the nickname, never the email. */
const PLAYER_NAME = (a: string) => `coalesce(nullif(${a}.nickname, ''), 'member ' || left(${a}.id::text, 8))`;

type Frag = ReturnType<typeof realIdentity>;

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });

function countryName(code: string): string {
  if (code === 'Other' || code === 'Unknown') return code;
  try {
    return regionNames.of(code) ?? code;
  } catch {
    return 'Unknown';
  }
}

/** analytics.events is created by the same release; a database without it answers the event tiles with no rows. */
async function hasEvents(tx: Tx): Promise<boolean> {
  const [row] = await tx<{ ok: boolean }[]>`SELECT to_regclass('analytics.events') IS NOT NULL AS ok`;
  return Boolean(row?.ok);
}

const SHOW_UPCOMING = new Set(['scheduled', 'content_pending', 'ready', 'entry_open', 'entry_closed']);
/** "#302 · Mon 30 Nov", plus the state of a show that hasn't simply finished. */
function showLabel(date: string, status: string): string {
  const day = new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const state = status === 'completed' ? ''
    : status === 'cancelled' || status === 'voided' ? ' (cancelled)'
      : status === 'paused' ? ' (paused)'
        : SHOW_UPCOMING.has(status) ? ' (upcoming)' : ' (live now)';
  return `#${orshabatobaEpisode(date)} · ${day.replace(',', '')}${state}`;
}

function range(tx: Tx, col: string, from: string, to: string) {
  return tx`${tx.unsafe(col)} >= ${dayStart(tx, from)} AND ${tx.unsafe(col)} < ${dayStart(tx, to)} + interval '1 day'`;
}

/** (anon, user_id): each anonymous browser id and the account it signed in as (posthog-js $identify). */
function identifyLinks(tx: Tx, ctx: Ctx, from: string, to: string) {
  const anon = anonIdExpr(tx, 'i', ctx);
  return tx`
    SELECT DISTINCT ON (${anon}) ${anon} AS anon, i.user_id
      FROM analytics.events i
     WHERE i.event = '$identify' AND ${range(tx, 'i.ts', from, to)}
       AND i.user_id IS NOT NULL AND ${anon} IS NOT NULL
     ORDER BY ${anon}, i.ts`;
}

/**
 * Tracked events of the given names on Georgia days [from, to] with their person: the account an anonymous browser
 * signed in as, else its own id. uid is that account id when known. Bots and seed fillers are always dropped; real
 * also drops staff, partner and team accounts (PostHog "filter out test accounts"); anonymous visitors stay.
 */
function personEvents(tx: Tx, ctx: Ctx, events: string[], from: string, to: string, real: boolean) {
  return tx`
    WITH idl AS (${identifyLinks(tx, ctx, from, to)})
    SELECT e.event, e.ts, e.host, e.props, coalesce(l.user_id, e.user_id) AS uid,
           coalesce(l.user_id::text, e.distinct_id) AS person
      FROM analytics.events e
      LEFT JOIN idl l ON l.anon = e.distinct_id
      LEFT JOIN users u ON u.id = ${eventAccount(tx, 'l', 'e')}
     WHERE e.event IN ${tx(events)} AND ${range(tx, 'e.ts', from, to)}
       AND (u.id IS NULL OR ${real ? tx`(${realIdentity(tx, 'u', ctx)})` : tx`NOT u.is_ai AND NOT u.is_seed`})`;
}

/** Tracked events of one name per Georgia day in [from, to]: (day, n); no rows when events are not collected here. */
function eventsPerDay(tx: Tx, ctx: Ctx, on: boolean, event: string, from: string, to: string) {
  return on
    ? tx`SELECT (ts AT TIME ZONE 'Asia/Tbilisi')::date AS day, count(*) AS n
           FROM (${personEvents(tx, ctx, [event], from, to, true)}) pe GROUP BY 1`
    : tx`SELECT NULL::date AS day, 0 AS n WHERE false`;
}

/** Funnel rows: step label, people who reached it, % of step 1. */
function funnelRows(labels: string[], counts: number[]): TileRow[] {
  const first = counts[0] ?? 0;
  return labels.map((step, i) => ({
    step,
    users: counts[i] ?? 0,
    conversion_pct: first > 0 ? Math.round((1000 * (counts[i] ?? 0)) / first) / 10 : 0,
  }));
}

/** Two-step funnel per label (rows: label, converted): the `limit` biggest labels by step 1, then 'Other'. */
async function funnelBy(
  tx: Tx, rows: Frag, limit: number, steps: [string, string], labelCol: string, name = (l: string) => l,
): Promise<TileRow[]> {
  const out = await tx<{ step: string; label: string; users: number; conversion_pct: number | null }[]>`
    WITH x AS (${rows}),
         r AS (SELECT label, row_number() OVER (ORDER BY count(*) DESC, label) AS rk FROM x GROUP BY label),
         g AS (SELECT CASE WHEN r.rk <= ${limit} THEN x.label ELSE 'Other' END AS label, min(r.rk) AS rk,
                      count(*)::int AS s1, count(*) FILTER (WHERE x.converted)::int AS s2
                 FROM x JOIN r USING (label) GROUP BY 1)
    SELECT v.step, g.label, v.users, round(100.0 * v.users / nullif(g.s1, 0), 1)::float8 AS conversion_pct
      FROM g CROSS JOIN LATERAL (VALUES (1, ${steps[0]}::text, g.s1), (2, ${steps[1]}::text, g.s2)) v(ord, step, users)
     ORDER BY g.rk, v.ord`;
  return out.map((r) => ({ step: r.step, [labelCol]: name(r.label), users: r.users, conversion_pct: r.conversion_pct }));
}

/**
 * Per member and session over tracked activity on Georgia days [from, to]: a session ends after 30 minutes without
 * any event, like PostHog's session-gap query. sec = first to last event of the session.
 */
function memberSessions(tx: Tx, ctx: Ctx, from: string, to: string) {
  return tx`
    WITH idl AS (${identifyLinks(tx, ctx, from, to)}),
    ev AS (
      SELECT coalesce(l.user_id, e.user_id) AS uid, e.ts FROM analytics.events e LEFT JOIN idl l ON l.anon = e.distinct_id
       WHERE ${range(tx, 'e.ts', from, to)}),
    m AS (
      SELECT ev.uid, ev.ts, lag(ev.ts) OVER (PARTITION BY ev.uid ORDER BY ev.ts) AS prev
        FROM ev JOIN users u ON u.id = ev.uid AND NOT u.is_guest AND ${eligible(tx, 'u', ctx)}),
    n AS (
      SELECT uid, ts, count(*) FILTER (WHERE prev IS NULL OR ts - prev > interval '30 minutes')
                        OVER (PARTITION BY uid ORDER BY ts ROWS UNBOUNDED PRECEDING) AS s
        FROM m)
    SELECT uid, s, extract(epoch FROM max(ts) - min(ts)) AS sec FROM n GROUP BY uid, s`;
}

/**
 * Forfeits per Georgia day in [from, to], by the day the match ended: quiz = Ranked, Friendly and Party Quiz matches
 * whose winner was decided by a forfeit, grid = Tic Tac Toe matches lost by forfeit or disconnect. Only matches with
 * at least one real person in them.
 */
function forfeitsPerDay(tx: Tx, ctx: Ctx, from: string, to: string) {
  const real = (col: string) => tx`EXISTS (SELECT 1 FROM match_players mp JOIN users u ON u.id = mp.user_id
                                           WHERE mp.match_id = ${tx.unsafe(col)} AND ${realIdentity(tx, 'u', ctx)})`;
  // The quiz test reads state_payload, which is large (stored out of line); the variant filter keeps Tic Tac Toe
  // and Auction rows from being unpacked for nothing.
  return tx`
    SELECT day, sum(quiz) AS quiz, sum(grid) AS grid FROM (
      SELECT (m.ended_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, 1 AS quiz, 0 AS grid
        FROM matches m
       WHERE NOT m.is_dev AND m.status = 'completed'
         AND m.game_variant IN ('ranked_sim', 'friendly_possession', 'friendly_party_quiz')
         AND m.started_at >= ${dayStart(tx, from)} - interval '1 day' AND ${range(tx, 'm.ended_at', from, to)}
         AND m.state_payload->>'winnerDecisionMethod' = 'forfeit' AND ${real('m.id')}
      UNION ALL
      SELECT (g.ended_at AT TIME ZONE 'Asia/Tbilisi')::date, 0, 1
        FROM football_grid_matches g
        JOIN matches m ON m.id = g.match_id AND NOT m.is_dev
       WHERE g.status = 'forfeited' AND ${range(tx, 'g.ended_at', from, to)} AND ${real('g.match_id')}) x
     GROUP BY day`;
}

const ACQ_CHANNEL = `CASE
  WHEN ft.id IS NULL THEN 'not tracked'
  WHEN ft.utm IN ('ig', 'instagram') THEN 'instagram'
  WHEN ft.utm IN ('fb', 'facebook') THEN 'facebook'
  WHEN ft.utm ~ '^[a-z0-9_.-]{1,40}$' THEN ft.utm
  WHEN ft.utm <> '' THEN 'other campaign'
  WHEN ft.ref ~ '(^|\\.)(facebook\\.com|fb\\.com|fb\\.me)$' THEN 'facebook'
  WHEN ft.ref ~ '(^|\\.)instagram\\.com$' THEN 'instagram'
  WHEN ft.ref ~ '(^|\\.)(youtube\\.com|youtu\\.be)$' THEN 'youtube'
  WHEN ft.ref ~ '(^|\\.)tiktok\\.com$' THEN 'tiktok'
  WHEN ft.ref ~ '(^|\\.)google(\\.[a-z]{2,3}){1,2}$' AND ft.ref !~ '^accounts\\.' THEN 'google organic'
  WHEN ft.ref ~ '(^|\\.)(bing\\.com|duckduckgo\\.com|yahoo(\\.[a-z]{2,3}){1,2})$' THEN 'other search'
  WHEN ft.ref = '' OR ft.ref = '$direct' THEN 'direct'
  ELSE 'other referral' END`;

export const extraDbTiles: TileDef[] = [
  // ── Quizball Funnels & Acquisition (1650459) ──
  {
    id: '8967871', // Friend Invite Funnel: Sent → Accepted
    note: `${OWN} Sent = copying a lobby code or link in the browser. Accepted = that person then joined a friend's `
      + 'lobby within 7 days (from the database) or joined one with a code in the browser.',
    async run(tx, ctx) {
      if (!(await hasEvents(tx))) return [];
      const t = georgiaToday();
      const f = tracked31();
      const [r] = await tx<{ s1: number; s2: number }[]>`
        WITH pe AS (${personEvents(tx, ctx, ['friend_lobby_invite_sent', 'friend_lobby_invite_accepted'], f, t, true)}),
        sent AS (
          SELECT person, uid, ts, event,
                 bool_or(event = 'friend_lobby_invite_accepted')
                   OVER (PARTITION BY person ORDER BY ts RANGE BETWEEN CURRENT ROW AND interval '7 days' FOLLOWING) AS ev_ok
            FROM pe),
        ok AS (
          SELECT DISTINCT s.person FROM sent s
           WHERE s.event = 'friend_lobby_invite_sent'
             AND (s.ev_ok
               OR EXISTS (SELECT 1 FROM lobby_members lm JOIN lobbies l ON l.id = lm.lobby_id
                           WHERE lm.user_id = s.uid AND l.mode = 'friendly' AND l.host_user_id <> s.uid
                             AND lm.joined_at >= s.ts AND lm.joined_at <= s.ts + interval '7 days')))
        SELECT (SELECT count(DISTINCT person) FROM sent WHERE event = 'friend_lobby_invite_sent')::int AS s1,
               (SELECT count(*) FROM ok)::int AS s2`;
      return funnelRows(['Invite sent', 'Invite accepted'], [r?.s1 ?? 0, r?.s2 ?? 0]);
    },
  },
  {
    id: '8967867', // Matchmaking Funnel: Started → Found → Match → Completed
    note: `${OWN} Searching and finding a human opponent are browser events; the match starting and finishing within `
      + 'the hour come from the database.',
    async run(tx, ctx) {
      if (!(await hasEvents(tx))) return [];
      const t = georgiaToday();
      const f = tracked31();
      const [r] = await tx<{ s1: number; s2: number; s3: number; s4: number }[]>`
        WITH pe AS (${personEvents(tx, ctx, ['matchmaking_started', 'matchmaking_human_found'], f, t, true)}),
        st AS (
          SELECT person, uid, ts, event,
                 min(CASE WHEN event = 'matchmaking_human_found' THEN ts END)
                   OVER (PARTITION BY person ORDER BY ts RANGE BETWEEN CURRENT ROW AND interval '1 hour' FOLLOWING) AS hf_ts
            FROM pe),
        st_only AS (SELECT person, uid, ts, hf_ts FROM st WHERE event = 'matchmaking_started'),
        combined AS (
          SELECT uid, ts, person, hf_ts, 0 AS kind, false AS is_completed, NULL::timestamptz AS ended_at FROM st_only
          UNION ALL
          SELECT mp.user_id AS uid, m.started_at AS ts, NULL::text AS person, NULL::timestamptz AS hf_ts,
                 1 AS kind, (m.status = 'completed') AS is_completed, m.ended_at
            FROM matches m JOIN match_players mp ON mp.match_id = m.id
           WHERE NOT m.is_dev
             AND m.started_at >= ${dayStart(tx, f)} - interval '5 minutes'
             AND m.started_at < ${dayStart(tx, t)} + interval '1 day' + interval '1 hour'),
        w AS (
          SELECT person, hf_ts, ts, kind,
                 bool_or(kind = 1)
                   OVER (PARTITION BY uid ORDER BY ts RANGE BETWEEN interval '5 minutes' PRECEDING AND interval '1 hour' FOLLOWING) AS has_match,
                 min(CASE WHEN kind = 1 AND is_completed THEN ended_at END)
                   OVER (PARTITION BY uid ORDER BY ts RANGE BETWEEN interval '5 minutes' PRECEDING AND interval '1 hour' FOLLOWING) AS min_done_end
            FROM combined),
        r AS (
          SELECT person,
                 max(CASE WHEN hf_ts IS NULL THEN 1
                          WHEN NOT coalesce(has_match, false) THEN 2
                          WHEN min_done_end IS NULL OR min_done_end > ts + interval '1 hour' THEN 3
                          ELSE 4 END) AS reached
            FROM w WHERE kind = 0
           GROUP BY person)
        SELECT count(*)::int AS s1, count(*) FILTER (WHERE reached >= 2)::int AS s2,
               count(*) FILTER (WHERE reached >= 3)::int AS s3, count(*) FILTER (WHERE reached >= 4)::int AS s4
          FROM r`;
      return funnelRows(['Matchmaking started', 'Opponent found', 'Match started', 'Match completed'],
        [r?.s1 ?? 0, r?.s2 ?? 0, r?.s3 ?? 0, r?.s4 ?? 0]);
    },
  },
  {
    id: '8967870', // Acquisition by channel (first-touch, real signups)
    note: `${OWN} Real signups = accounts created since then that finished onboarding (database). Channel = the UTM `
      + 'source of the first page they opened, else the site that sent them; "not tracked" = no page view recorded.',
    async run(tx, ctx) {
      if (!(await hasEvents(tx))) return [];
      const t = georgiaToday();
      const f = tracked31();
      return tx`
        WITH idl AS (${identifyLinks(tx, ctx, f, t)}),
        a AS (SELECT s.id FROM (${signups(tx, ctx, f, t)}) s JOIN users u ON u.id = s.id WHERE u.onboarding_complete),
        ids AS (SELECT a.id, a.id::text AS did FROM a UNION SELECT l.user_id, l.anon FROM idl l JOIN a ON a.id = l.user_id),
        ft AS (
          SELECT DISTINCT ON (ids.id) ids.id,
                 lower(coalesce(nullif(e.props->>'utm_source', ''), nullif(e.props->>'$session_entry_utm_source', ''), '')) AS utm,
                 lower(coalesce(nullif(e.referring_domain, ''), nullif(e.props->>'$session_entry_referring_domain', ''), '')) AS ref
            FROM ids JOIN analytics.events e ON e.distinct_id = ids.did
           WHERE e.event = '$pageview' AND ${range(tx, 'e.ts', f, t)}
           ORDER BY ids.id, e.ts)
        SELECT ${tx.unsafe(ACQ_CHANNEL)} AS channel, count(*)::int AS signups
          FROM a LEFT JOIN ft ON ft.id = a.id
         GROUP BY 1 ORDER BY signups DESC, channel`;
    },
  },
  {
    id: '9131495', // Signup Success by Method (Google vs Facebook)
    note: `${OWN} Tapped = people who tapped a sign-in button (method of their first tap). Real signups = those whose `
      + 'tap led to a new account created since then that finished onboarding (database).',
    async run(tx, ctx) {
      if (!(await hasEvents(tx))) return [];
      const t = georgiaToday();
      const f = tracked31();
      return tx`
        WITH mm AS (
          SELECT DISTINCT ON (person) person, uid, ts, props->>'method' AS method
            FROM (${personEvents(tx, ctx, ['auth_started'], f, t, true)}) pe
           WHERE props->>'method' IN ('google', 'facebook', 'email')
           ORDER BY person, ts)
        SELECT mm.method, count(*)::int AS auth_intent_users, count(u.id)::int AS real_signups,
               round(100.0 * count(u.id) / count(*), 1)::float8 AS success_pct
          FROM mm
          LEFT JOIN users u ON u.id = mm.uid AND NOT u.is_guest AND u.onboarding_complete AND ${range(tx, 'u.created_at', f, t)}
                           -- A returning sign-in is intent only; web clocks get 10 minutes of slack.
                           AND u.created_at >= mm.ts - interval '10 minutes'
         GROUP BY mm.method ORDER BY auth_intent_users DESC, mm.method`;
    },
  },

  // ── Quizball Monetization (1650461) ──
  {
    id: '8967888', // Purchase Cancellation Rate
    note: `${LAST_31} Purchased = completed coin purchases in the store (database). Cancelled = the buy window closed `
      + `without buying, from our own tracking (no value before it started). ${OWN}`,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      const evOn = await hasEvents(tx);
      return tx`
        WITH p AS (
          SELECT (p.created_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, count(*) AS n
            FROM store_purchases p JOIN users u ON u.id = p.user_id
           WHERE p.status = 'completed' AND p.currency = 'coins' AND ${range(tx, 'p.created_at', f, t)}
             AND ${realIdentity(tx, 'u', ctx)}
           GROUP BY 1),
        c AS (${eventsPerDay(tx, ctx, evOn, 'purchase_cancelled', since(f), t)})
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, coalesce(p.n, 0)::int AS purchased,
               CASE WHEN ${evOn}::boolean AND d::date >= ${TRACKING_START}::date THEN coalesce(c.n, 0)::int END AS cancelled
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d
          LEFT JOIN p ON p.day = d::date LEFT JOIN c ON c.day = d::date
         ORDER BY d`;
    },
  },

  // ── Quizball Reliability (1650462) ──
  {
    id: '8967893', // Match Disconnects & Forfeits
    note: `${LAST_31} Forfeits = Ranked, Friendly and Party Quiz matches that ended by a forfeit (a player quit or did `
      + 'not come back), from the database; Tic Tac Toe forfeits and disconnect losses have their own line. PostHog '
      + 'counted the forfeit notice in the browser. Disconnects = a match pausing because a player dropped, from our '
      + `own tracking (no value before it started). ${OWN}`,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      const evOn = await hasEvents(tx);
      return tx`
        WITH ff AS (${forfeitsPerDay(tx, ctx, f, t)}),
             dc AS (${eventsPerDay(tx, ctx, evOn, 'match_disconnected', since(f), t)})
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               CASE WHEN ${evOn}::boolean AND d::date >= ${TRACKING_START}::date THEN coalesce(dc.n, 0)::int END AS disconnects,
               coalesce(ff.quiz, 0)::int AS forfeits, coalesce(ff.grid, 0)::int AS tic_tac_toe_forfeits
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d
          LEFT JOIN ff ON ff.day = d::date LEFT JOIN dc ON dc.day = d::date
         ORDER BY d`;
    },
  },
  {
    id: '8967895', // Disconnect Rate (% of matches)
    note: `${OWN} Disconnects (a match pausing because a player dropped) per 100 match starts by real players `
      + '(database), over the same days.',
    async run(tx, ctx) {
      if (!(await hasEvents(tx))) return [];
      const t = georgiaToday();
      const f = tracked31();
      return tx`
        WITH ms AS (
          SELECT count(*) AS n FROM matches m
           WHERE NOT m.is_dev AND ${range(tx, 'm.started_at', f, t)}
             AND EXISTS (SELECT 1 FROM match_players mp JOIN users u ON u.id = mp.user_id
                          WHERE mp.match_id = m.id AND ${realIdentity(tx, 'u', ctx)})),
        dc AS (SELECT count(*) AS n FROM (${personEvents(tx, ctx, ['match_disconnected'], f, t, true)}) pe)
        SELECT round(100.0 * dc.n / nullif(ms.n, 0), 2)::float8 AS disconnect_rate_pct,
               dc.n::int AS disconnects, ms.n::int AS matches_started
          FROM ms, dc`;
    },
  },

  // ── Player Engagement & Session Stats (1651773) ──
  {
    id: '8975519', // Top 15 — Avg session length (real players)
    note: `${OWN} Members with at least 2 sessions; a session ends after 30 minutes without any tracked activity.`,
    async run(tx, ctx) {
      if (!(await hasEvents(tx))) return [];
      return tx`
        WITH ss AS (${memberSessions(tx, ctx, tracked31(), georgiaToday())}),
        top AS (
          SELECT uid, count(*) AS sessions, avg(sec) AS avg_sec, max(sec) AS max_sec, sum(sec) AS total_sec
            FROM ss GROUP BY uid HAVING sum(sec) > 0 AND count(*) >= 2
           ORDER BY avg(sec) DESC, uid LIMIT 15)
        SELECT ${tx.unsafe(PLAYER_NAME('u'))} AS player, top.sessions::int,
               round(top.avg_sec / 60, 1)::float8 AS avg_session_min, round(top.max_sec / 60, 1)::float8 AS longest_min,
               round(top.total_sec / 60, 1)::float8 AS total_min
          FROM top JOIN users u ON u.id = top.uid
         ORDER BY top.avg_sec DESC, player`;
    },
  },
  {
    id: '8975523', // Top 15 — Total play time + games (real players)
    note: `${OWN} Members; a session ends after 30 minutes without any tracked activity. Matches started and daily `
      + 'challenges completed come from the database, over the same days.',
    async run(tx, ctx) {
      if (!(await hasEvents(tx))) return [];
      const t = georgiaToday();
      const f = tracked31();
      return tx`
        WITH ss AS (${memberSessions(tx, ctx, f, t)}),
        top AS (
          SELECT uid, count(*) AS sessions, max(sec) AS max_sec, sum(sec) AS total_sec
            FROM ss GROUP BY uid HAVING sum(sec) > 0
           ORDER BY sum(sec) DESC, uid LIMIT 15),
        mt AS (
          SELECT mp.user_id, count(*) AS n FROM top
            JOIN match_players mp ON mp.user_id = top.uid
            JOIN matches m ON m.id = mp.match_id AND NOT m.is_dev AND ${range(tx, 'm.started_at', f, t)}
           GROUP BY 1),
        dl AS (
          SELECT dc.user_id, count(*) AS n FROM top
            JOIN daily_challenge_completions dc ON dc.user_id = top.uid AND ${range(tx, 'dc.completed_at', f, t)}
           GROUP BY 1)
        SELECT ${tx.unsafe(PLAYER_NAME('u'))} AS player,
               round(top.total_sec / 60, 1)::float8 AS total_play_min, round(top.max_sec / 60, 1)::float8 AS longest_session_min,
               top.sessions::int, coalesce(mt.n, 0)::int AS matches, coalesce(dl.n, 0)::int AS dailies
          FROM top JOIN users u ON u.id = top.uid
          LEFT JOIN mt ON mt.user_id = top.uid LEFT JOIN dl ON dl.user_id = top.uid
         ORDER BY top.total_sec DESC, player`;
    },
  },

  // ── Active Users (1711580) ──
  {
    id: '12056497', // ორშაბათობა — players per show night (was: Weekend League participation — last 7 days)
    note: 'Every ორშაბათობა show night, newest first, real people only (bots, staff, the host and deleted accounts '
      + 'left out). Joined = signed up for the night; played = answered at least one question. Returning = played an '
      + 'earlier show that ran (not cancelled); new accounts = joined and created in the 7 Georgia days up to the show. An upcoming show counts '
      + 'sign-ups so far. The last row counts each person once over the nights that have taken place. Cancelled nights nobody joined are '
      + 'hidden.',
    async run(tx, ctx) {
      const rows = await tx<{
        show_date: string; status: string; joined: number; played: number; returning_players: number; new_accounts: number;
      }[]>`
        WITH shows AS (
          SELECT DISTINCT ON (config->>'event_date') id, (config->>'event_date')::date AS show_date, status,
                 status NOT IN ('cancelled', 'voided') AS ran,
                 -- A paused show keeps its earlier state: paused before it began is still upcoming.
                 status NOT IN ('cancelled', 'voided')
                   AND (CASE WHEN status = 'paused' THEN coalesce(paused_from_status, status) ELSE status END)
                       <> ALL(${[...SHOW_UPCOMING]}::text[]) AS started,
                 lower(config->>'host_email') AS host_email
            FROM wl_tournaments
           WHERE config->>'event_slug' = ${SHOW_PACK_SLUGS[0]} AND pg_input_is_valid(config->>'event_date', 'date')
           ORDER BY config->>'event_date', created_at DESC),
        p AS (
          SELECT s.show_date, s.ran, s.started, e.user_id, u.created_at,
                 EXISTS (SELECT 1 FROM wl_answers a WHERE a.tournament_id = s.id AND a.user_id = e.user_id) AS played
            FROM shows s JOIN wl_entries e ON e.tournament_id = s.id
            JOIN users u ON u.id = e.user_id AND ${eligible(tx, 'u', ctx)} AND u.pending_deletion_at IS NULL
           WHERE lower(coalesce(u.email, '')) IS DISTINCT FROM s.host_email),
        per AS (
          SELECT p.show_date, count(*)::int AS joined, count(*) FILTER (WHERE p.played)::int AS played,
                 count(*) FILTER (WHERE EXISTS (SELECT 1 FROM p q WHERE q.user_id = p.user_id AND q.played AND q.ran
                                                   AND q.show_date < p.show_date))::int AS returning_players,
                 count(*) FILTER (WHERE p.created_at >= ((p.show_date - 6)::timestamp AT TIME ZONE 'Asia/Tbilisi')
                                    AND p.created_at < ((p.show_date + 1)::timestamp AT TIME ZONE 'Asia/Tbilisi'))::int AS new_accounts
            FROM p GROUP BY p.show_date)
        SELECT s.show_date::text AS show_date, s.status, coalesce(per.joined, 0) AS joined, coalesce(per.played, 0) AS played,
               coalesce(per.returning_players, 0) AS returning_players, coalesce(per.new_accounts, 0) AS new_accounts
          FROM shows s LEFT JOIN per ON per.show_date = s.show_date
         WHERE s.ran OR per.joined > 0
        UNION ALL
        SELECT NULL, NULL, count(DISTINCT user_id)::int, count(DISTINCT user_id) FILTER (WHERE played)::int, NULL, NULL
          FROM p WHERE started
         ORDER BY show_date DESC NULLS LAST`;
      return rows.map((r) => r.show_date == null
        ? { show: 'All shows (unique people)', joined: r.joined, played: r.played, first_show: null, returning_players: null, new_accounts: null }
        : {
          show: showLabel(r.show_date, r.status),
          joined: r.joined,
          played: r.played,
          first_show: r.joined - r.returning_players,
          returning_players: r.returning_players,
          new_accounts: r.new_accounts,
        });
    },
  },

  // ── Matches & Game Modes (2057257) ──
  {
    id: '11542046', // Daily challenge activity — raw counts
    note: `${OWN} Raw browser counts on quizball.io, repeats included: the database has no record of starts or `
      + 'quits, so completions are counted the same way to keep the ratio meaningful.',
    async run(tx, ctx) {
      if (!(await hasEvents(tx))) return [];
      return tx`
        WITH c AS (
          SELECT coalesce(props->>'challenge_type', 'unknown') AS challenge,
                 count(*) FILTER (WHERE event = 'daily_challenge_started') AS started,
                 count(*) FILTER (WHERE event = 'daily_challenge_completed') AS completed,
                 count(*) FILTER (WHERE event = 'daily_challenge_quit') AS quit
            FROM (${personEvents(tx, ctx, ['daily_challenge_started', 'daily_challenge_completed', 'daily_challenge_quit'],
              tracked31(), georgiaToday(), true)}) pe
           WHERE host IN ('quizball.io', 'www.quizball.io')
           GROUP BY 1)
        SELECT challenge, started::int, completed::int, quit::int,
               round(100.0 * completed / nullif(started, 0), 1)::float8 AS raw_completed_per_100_starts
          FROM c ORDER BY started DESC, challenge`;
    },
  },

  // ── Guest play → signup → member journey (2118067) ──
  {
    id: '12068027', // Guest journey flow
    note: `${LAST_31} The 30 most common moves from one step to the next, from the guest journey records. Like `
      + 'PostHog, a journey restarts after 30 minutes without activity, repeats in a row count once, and only its first '
      + '8 steps are shown.',
    async run(tx) {
      const t = georgiaToday();
      const f = last31();
      // The window sort spills to disk at the default work_mem and doubles the run time.
      await tx.unsafe(`SET LOCAL work_mem = '64MB'`);
      return tx`
        -- Filter the window first: a window function straight off the table makes the planner walk every event in
        -- guest order through the (guest_id, dedupe_key) index (30 s on prod) instead of scanning once.
        WITH e AS MATERIALIZED (
          SELECT guest_id, occurred_at AS ts, event || ' / ' || coalesce(properties->>'mode', 'account') AS item
            FROM guest_journey_events WHERE ${range(tx, 'occurred_at', f, t)}),
        x AS (
          SELECT guest_id, ts, item, lag(ts) OVER w AS prev_ts, lag(item) OVER w AS prev_item
            FROM e WINDOW w AS (PARTITION BY guest_id ORDER BY ts, item)),
        s AS (
          SELECT guest_id, ts, item,
                 count(*) FILTER (WHERE prev_ts IS NULL OR ts - prev_ts > interval '30 minutes')
                   OVER (PARTITION BY guest_id ORDER BY ts, item ROWS UNBOUNDED PRECEDING) AS sess,
                 prev_ts IS NOT NULL AND ts - prev_ts <= interval '30 minutes' AND prev_item = item AS dup
            FROM x),
        c AS (
          SELECT ts, item, row_number() OVER w AS step, lead(item) OVER w AS nxt, lead(ts) OVER w AS nxt_ts
            FROM s WHERE NOT dup WINDOW w AS (PARTITION BY guest_id, sess ORDER BY ts, item))
        SELECT step || '_' || item AS source, (step + 1) || '_' || nxt AS target, count(*)::int AS value,
               round(avg(extract(epoch FROM nxt_ts - ts)))::int AS avg_seconds
          FROM c WHERE nxt IS NOT NULL AND step < 8
         GROUP BY step, item, nxt ORDER BY value DESC, source, target LIMIT 30`;
    },
  },

  // ── QuizBall — Countries & Guest Growth (2136019) ──
  {
    id: '12223230', // Today's new accounts → lobby invite copied, by country
    note: `${OWN} Country saved on the account. A copy is the lobby code or link copied within 24 hours of signing up.`,
    async run(tx, ctx) {
      if (!(await hasEvents(tx))) return [];
      const t = georgiaToday();
      return funnelBy(tx, tx`
        WITH cp AS MATERIALIZED (
          SELECT uid, ts FROM (${personEvents(tx, ctx, ['friend_lobby_invite_sent', 'lobby_invite_copied'], t, t, false)}) pe
           WHERE uid IS NOT NULL AND coalesce(props->>'method', '') <> 'social_share')
        SELECT CASE WHEN u.country ~ '^[A-Z]{2}$' AND u.country NOT IN ('XX', 'ZZ') THEN u.country ELSE 'Unknown' END AS label,
               EXISTS (SELECT 1 FROM cp WHERE cp.uid = u.id AND cp.ts >= u.created_at AND cp.ts <= u.created_at + interval '1 day') AS converted
          FROM (${signups(tx, ctx, t, t)}) s JOIN users u ON u.id = s.id
      `, 12, ['New account', 'Copied a lobby invite'], 'country', countryName);
    },
  },
];
