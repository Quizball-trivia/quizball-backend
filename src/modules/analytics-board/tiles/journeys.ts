import type { Tx } from '../analytics-board.db.js';
import type { TileDef, TileRow } from '../analytics-board.types.js';
import { addDays, georgiaToday } from '../analytics-board.days.js';
import { type Ctx, dayStart, realIdentity, signups } from '../analytics-board.sql.js';

/**
 * PostHog dashboards "Guest play → signup → member journey" (2118067), "QuizBall — Countries & Guest Growth"
 * (2136019), "Quizball Funnels & Acquisition" (1650459) and "Quizball Monetization" (1650461).
 * The guest events PostHog charted are written by the backend to guest_journey_events first and only then sent
 * to PostHog, so the guest tiles read that table and match PostHog's counts. Countries are shown as English names.
 */

const last15 = () => addDays(georgiaToday(), -14);
const last31 = () => addDays(georgiaToday(), -30);
const ACCOUNTS_SINCE = '2026-08-11';

const ACCOUNT_COUNTRY = 'Country saved on the account: detected from the connection at signup, members can change it later.';
const SEVEN_DAY_FUNNEL = 'Guests who started a guest game in the last 30 days; a signup counts when it came within 7 days of a guest game.';

/** A SQL fragment built with tx`…`. */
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

/** ISO country code, or 'Unknown' when missing or not a country (connection lookups return placeholders). */
function countryCode(tx: Tx, col: string) {
  return tx.unsafe(`CASE WHEN ${col} ~ '^[A-Z]{2}$' AND ${col} NOT IN ('XX', 'ZZ') THEN ${col} ELSE 'Unknown' END`);
}

function range(tx: Tx, col: string, from: string, to: string) {
  return tx`${tx.unsafe(col)} >= ${dayStart(tx, from)} AND ${tx.unsafe(col)} < ${dayStart(tx, to)} + interval '1 day'`;
}

/** A guest journey that is not linked to a staff, partner, bot or internal account. */
function realJourney(tx: Tx, ctx: Ctx, j: string) {
  return tx`(${tx.unsafe(j)}.linked_user_id IS NULL OR EXISTS (
    SELECT 1 FROM users lu WHERE lu.id = ${tx.unsafe(j)}.linked_user_id AND ${realIdentity(tx, 'lu', ctx)}))`;
}

/** One row per guest journey event of one kind in [from, to]: (day, id = guest id, mode, country). */
function guestEvents(tx: Tx, ctx: Ctx, event: string, from: string, to: string) {
  return tx`
    SELECT (e.occurred_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, e.guest_id AS id,
           coalesce(e.properties->>'mode', 'Unknown') AS mode, ${countryCode(tx, `(e.properties->>'guest_country')`)} AS country
      FROM guest_journey_events e
      JOIN guest_journeys j ON j.guest_id = e.guest_id
     WHERE e.event = ${event} AND ${range(tx, 'e.occurred_at', from, to)} AND ${realJourney(tx, ctx, 'j')}
  `;
}

/** Real Quizball accounts created in [from, to]: (day, id, country code, onboarded). */
function accounts(tx: Tx, ctx: Ctx, from: string, to: string) {
  return tx`
    SELECT s.day, s.id, u.created_at, u.onboarding_complete AS onboarded, ${countryCode(tx, 'u.country')} AS country
      FROM (${signups(tx, ctx, from, to)}) s JOIN users u ON u.id = s.id
  `;
}

/**
 * One row per guest who started a guest game in [from, to], the way PostHog's ordered funnel with a 7-day window
 * counts them. A guest stops sending guest events once linked, so every guest game comes before the signup.
 * signed_up_at: the account was created within 7 days after one of those games. entered_at: the earliest such
 * game (PostHog measures time to convert from it). member_play_at: first game as the new member, within 7 days of
 * the guest's last guest game.
 */
function guestFunnel(tx: Tx, ctx: Ctx, from: string, to: string) {
  return tx`
    -- Filter the window first: grouping straight off the table makes the planner walk every event in guest order
    -- through the (guest_id, dedupe_key) index (30 s on prod) instead of hashing the window (1.5 s).
    WITH e AS MATERIALIZED (
      SELECT e.guest_id, e.event, e.occurred_at FROM guest_journey_events e
       WHERE e.event IN ('guest_play_started', 'guest_member_play_started') AND ${range(tx, 'e.occurred_at', from, to)}
    ),
    ev AS (
      SELECT j.guest_id, j.country, j.first_mode, j.linked_at, j.link_type, j.linked_user_id,
             max(e.occurred_at) FILTER (WHERE e.event = 'guest_play_started') AS last_play,
             min(e.occurred_at) FILTER (WHERE e.event = 'guest_play_started'
                                          AND e.occurred_at >= j.linked_at - interval '7 days') AS window_play,
             min(e.occurred_at) FILTER (WHERE e.event = 'guest_member_play_started') AS member_play
        FROM e JOIN guest_journeys j ON j.guest_id = e.guest_id
       WHERE ${realJourney(tx, ctx, 'j')}
       GROUP BY j.guest_id
    )
    SELECT ev.guest_id AS id, ${countryCode(tx, 'ev.country')} AS country, coalesce(ev.first_mode, 'Unknown') AS first_mode,
           ev.window_play AS entered_at, c.signed_up_at,
           CASE WHEN c.signed_up_at IS NOT NULL AND ev.member_play <= ev.last_play + interval '7 days' THEN ev.member_play END AS member_play_at
      FROM ev
      LEFT JOIN LATERAL (
        SELECT ev.linked_at AS signed_up_at FROM users u
         WHERE u.id = ev.linked_user_id AND ev.link_type = 'signup' AND ev.window_play IS NOT NULL AND ${realIdentity(tx, 'u', ctx)}
      ) c ON true
     WHERE ev.last_play IS NOT NULL
  `;
}

/** Distinct ids per label: the `limit` biggest labels, the rest merged into 'Other' (each id counted once there). */
async function ranked(
  tx: Tx, rows: Frag, limit: number, labelCol: string, valueCol: string, name = (l: string) => l,
): Promise<TileRow[]> {
  const out = await tx<{ label: string; n: number }[]>`
    WITH x AS (${rows}),
         r AS (SELECT label, row_number() OVER (ORDER BY count(DISTINCT id) DESC, label) AS rk FROM x GROUP BY label)
    SELECT CASE WHEN r.rk <= ${limit} THEN x.label ELSE 'Other' END AS label, count(DISTINCT x.id)::int AS n
      FROM x JOIN r USING (label) GROUP BY 1 ORDER BY 2 DESC, 1`;
  return out.map((r) => ({ [labelCol]: name(r.label), [valueCol]: r.n }));
}

/** Distinct ids per day and label, one column per label (the `limit` biggest over the range, then 'Other'). */
async function dailyByLabel(
  tx: Tx, rows: Frag, from: string, to: string, limit: number, name = (l: string) => l,
): Promise<TileRow[]> {
  const out = await tx<{ day: string; label: string | null; rk: number | null; n: number }[]>`
    WITH x AS (${rows}),
         r AS (SELECT label, row_number() OVER (ORDER BY count(DISTINCT id) DESC, label)::int AS rk FROM x GROUP BY label),
         c AS (SELECT x.day, CASE WHEN r.rk <= ${limit} THEN x.label ELSE 'Other' END AS label,
                      least(r.rk, ${limit} + 1) AS rk, count(DISTINCT x.id)::int AS n
                 FROM x JOIN r USING (label) GROUP BY 1, 2, 3)
    SELECT to_char(d::date, 'YYYY-MM-DD') AS day, c.label, c.rk, coalesce(c.n, 0)::int AS n
      FROM generate_series(${from}::date, ${to}::date, interval '1 day') d LEFT JOIN c ON c.day = d::date
     ORDER BY d, c.rk`;
  const order = new Map<string, number>();
  for (const r of out) if (r.label !== null && r.rk !== null) order.set(r.label, r.rk);
  const labels = [...order.entries()].sort((a, b) => a[1] - b[1]).map(([l]) => l);
  const byDay = new Map<string, TileRow>();
  for (const r of out) {
    let row = byDay.get(r.day);
    if (!row) {
      row = { day: r.day, ...Object.fromEntries(labels.map((l) => [name(l), 0])) };
      byDay.set(r.day, row);
    }
    if (r.label !== null) row[name(r.label)] = r.n;
  }
  return [...byDay.values()];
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

/** Completed coin purchases in the store by real members (the web app's item_purchased fired on exactly these). */
function storePurchases(tx: Tx, ctx: Ctx, from: string, to: string) {
  return tx`
    SELECT (p.created_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, p.id, p.user_id, p.amount_cents AS cost,
           coalesce(sp.name->>'en', sp.slug) AS item
      FROM store_purchases p
      JOIN store_products sp ON sp.id = p.product_id
      JOIN users u ON u.id = p.user_id
     WHERE p.status = 'completed' AND p.currency = 'coins' AND ${range(tx, 'p.created_at', from, to)}
       AND ${realIdentity(tx, 'u', ctx)}
  `;
}

const GUEST_STEPS: [string, string] = ['Played as a guest', 'Signed up within 7 days'];

/** Today's new accounts → did something within 24 hours of signing up, by account country. */
function newAccountsDid(tx: Tx, ctx: Ctx, did: Frag) {
  const t = georgiaToday();
  return funnelBy(tx, tx`
    SELECT a.country AS label, EXISTS (${did}) AS converted FROM (${accounts(tx, ctx, t, t)}) a
  `, 12, ['New account', 'Within 24 hours'], 'country', countryName);
}

export const journeysTiles: TileDef[] = [
  // ── Guest play → signup → member journey (2118067) ──
  {
    id: '12068008', // Guest players — daily
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH x AS (SELECT day, count(DISTINCT id)::int AS n FROM (${guestEvents(tx, ctx, 'guest_play_started', f, t)}) e GROUP BY day)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, coalesce(x.n, 0)::int AS guest_players
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN x ON x.day = d::date
         ORDER BY d`;
    },
  },
  {
    id: '12068009', // Guest players by country (last 30 days)
    run: (tx, ctx) => ranked(tx, tx`SELECT country AS label, id FROM (${guestEvents(tx, ctx, 'guest_play_started', last31(), georgiaToday())}) e`,
      25, 'country', 'guest_players', countryName),
  },
  {
    id: '12068010', // Games guests play (last 30 days)
    run: (tx, ctx) => ranked(tx, tx`SELECT mode AS label, id FROM (${guestEvents(tx, ctx, 'guest_play_started', last31(), georgiaToday())}) e`,
      25, 'mode', 'guest_players'),
  },
  {
    id: '12068011', // Games played after signup (last 30 days)
    run: (tx, ctx) => ranked(tx, tx`SELECT mode AS label, id FROM (${guestEvents(tx, ctx, 'guest_member_play_started', last31(), georgiaToday())}) e`,
      25, 'mode', 'members'),
  },
  {
    id: '12068012', // Existing members returning from guest play
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH x AS (
          -- Several guest browsers can link to the same member on one day: count the member once.
          SELECT (j.linked_at AT TIME ZONE 'Asia/Tbilisi')::date AS day,
                 count(DISTINCT coalesce(j.linked_user_id::text, j.guest_id::text))::int AS n
            FROM guest_journeys j LEFT JOIN users u ON u.id = j.linked_user_id
           WHERE j.link_type = 'existing_member' AND ${range(tx, 'j.linked_at', f, t)}
             AND (u.id IS NULL OR (${realIdentity(tx, 'u', ctx)}))
           GROUP BY 1)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, coalesce(x.n, 0)::int AS returning_members
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN x ON x.day = d::date
         ORDER BY d`;
    },
  },
  {
    id: '12068021', // Guest play → new signup (7-day conversion)
    note: SEVEN_DAY_FUNNEL,
    async run(tx, ctx) {
      return tx`
        WITH f AS MATERIALIZED (${guestFunnel(tx, ctx, last31(), georgiaToday())}),
             s AS (SELECT count(*)::int AS s1, count(signed_up_at)::int AS s2 FROM f)
        SELECT v.step, v.users, round(100.0 * v.users / nullif(s.s1, 0), 1)::float8 AS conversion_pct
          FROM s CROSS JOIN LATERAL (VALUES (1, ${GUEST_STEPS[0]}::text, s.s1), (2, ${GUEST_STEPS[1]}::text, s.s2)) v(ord, step, users)
         ORDER BY v.ord`;
    },
  },
  {
    id: '12068023', // Signup conversion by guest country
    note: SEVEN_DAY_FUNNEL,
    run: (tx, ctx) => funnelBy(tx, tx`
      SELECT country AS label, signed_up_at IS NOT NULL AS converted FROM (${guestFunnel(tx, ctx, last31(), georgiaToday())}) f
    `, 25, GUEST_STEPS, 'country', countryName),
  },
  {
    id: '12068024', // Signup conversion by first game
    note: SEVEN_DAY_FUNNEL,
    run: (tx, ctx) => funnelBy(tx, tx`
      SELECT first_mode AS label, signed_up_at IS NOT NULL AS converted FROM (${guestFunnel(tx, ctx, last31(), georgiaToday())}) f
    `, 25, GUEST_STEPS, 'first_game'),
  },
  {
    id: '12068025', // Guest → signup → member play
    note: `${SEVEN_DAY_FUNNEL} Member play must also come within those 7 days.`,
    async run(tx, ctx) {
      return tx`
        WITH f AS MATERIALIZED (${guestFunnel(tx, ctx, last31(), georgiaToday())}),
             s AS (SELECT count(*)::int AS s1, count(signed_up_at)::int AS s2, count(member_play_at)::int AS s3 FROM f)
        SELECT v.step, v.users, round(100.0 * v.users / nullif(s.s1, 0), 1)::float8 AS conversion_pct
          FROM s CROSS JOIN LATERAL (VALUES (1, ${GUEST_STEPS[0]}::text, s.s1), (2, ${GUEST_STEPS[1]}::text, s.s2),
                                            (3, 'Played as a member'::text, s.s3)) v(ord, step, users)
         ORDER BY v.ord`;
    },
  },
  {
    id: '12068026', // Time from guest play to signup
    note: 'Guests who signed up within 7 days of a guest game in the last 30 days, grouped by how long after that game; % is of those signups.',
    async run(tx, ctx) {
      return tx`
        WITH f AS MATERIALIZED (${guestFunnel(tx, ctx, last31(), georgiaToday())}),
             b AS (SELECT CASE WHEN dt < 60 THEN 1 WHEN dt < 600 THEN 2 WHEN dt < 3600 THEN 3
                               WHEN dt < 86400 THEN 4 WHEN dt < 259200 THEN 5 ELSE 6 END AS ord
                     FROM (SELECT extract(epoch FROM signed_up_at - entered_at) AS dt FROM f WHERE signed_up_at IS NOT NULL) q)
        SELECT v.step, count(b.ord)::int AS users,
               round(100.0 * count(b.ord) / nullif(sum(count(b.ord)) OVER (), 0), 1)::float8 AS conversion_pct
          FROM (VALUES (1, 'Under 1 minute'), (2, '1–10 minutes'), (3, '10–60 minutes'), (4, '1–24 hours'),
                       (5, '1–3 days'), (6, '3–7 days')) v(ord, step)
          LEFT JOIN b ON b.ord = v.ord
         GROUP BY v.ord, v.step ORDER BY v.ord`;
    },
  },

  // ── QuizBall — Countries & Guest Growth (2136019) ──
  {
    id: '12223033', // New accounts by country — today
    note: ACCOUNT_COUNTRY,
    run: (tx, ctx) => {
      const t = georgiaToday();
      return ranked(tx, tx`SELECT country AS label, id FROM (${accounts(tx, ctx, t, t)}) a`, 20, 'country', 'new_accounts', countryName);
    },
  },
  {
    id: '12223034', // Guest players by country — today
    run: (tx, ctx) => {
      const t = georgiaToday();
      return ranked(tx, tx`SELECT country AS label, id FROM (${guestEvents(tx, ctx, 'guest_play_started', t, t)}) e`,
        20, 'country', 'guest_players', countryName);
    },
  },
  {
    id: '12223035', // Guest-linked new accounts by country — today
    run: (tx, ctx) => {
      const t = georgiaToday();
      return ranked(tx, tx`
        SELECT ${countryCode(tx, 'j.country')} AS label, j.guest_id AS id
          FROM guest_journeys j JOIN users u ON u.id = j.linked_user_id
         WHERE j.link_type = 'signup' AND ${range(tx, 'j.linked_at', t, t)} AND ${realIdentity(tx, 'u', ctx)}
      `, 20, 'country', 'guest_signups', countryName);
    },
  },
  {
    id: '12223036', // Guest players by country — daily trend (14 days)
    run: (tx, ctx) => {
      const t = georgiaToday();
      const f = last15();
      return dailyByLabel(tx, tx`SELECT day, country AS label, id FROM (${guestEvents(tx, ctx, 'guest_play_started', f, t)}) e`,
        f, t, 12, countryName);
    },
  },
  {
    id: '12223037', // New accounts by country — daily trend (30 days)
    note: ACCOUNT_COUNTRY,
    run: (tx, ctx) => {
      const t = georgiaToday();
      const f = last31();
      return dailyByLabel(tx, tx`SELECT day, country AS label, id FROM (${accounts(tx, ctx, f, t)}) a`, f, t, 12, countryName);
    },
  },
  {
    id: '12223068', // New accounts by country — since 11 Aug 2026
    note: ACCOUNT_COUNTRY,
    run: (tx, ctx) => ranked(tx, tx`SELECT country AS label, id FROM (${accounts(tx, ctx, ACCOUNTS_SINCE, georgiaToday())}) a`,
      25, 'country', 'new_accounts', countryName),
  },
  {
    id: '12223228', // Today's new accounts → friendly lobby created, by country
    note: `${ACCOUNT_COUNTRY} Counts any friends lobby the new member created, room games included.`,
    run: (tx, ctx) => newAccountsDid(tx, ctx, tx`
      SELECT 1 FROM lobbies l
       WHERE l.host_user_id = a.id AND l.mode = 'friendly'
         AND l.created_at >= a.created_at AND l.created_at <= a.created_at + interval '1 day'
    `),
  },
  {
    id: '12223229', // Today's new accounts → friendly match started, by country
    note: `${ACCOUNT_COUNTRY} A friendly match is any match started from a friends lobby, Football Grid with friends included.`,
    run: (tx, ctx) => newAccountsDid(tx, ctx, tx`
      SELECT 1 FROM match_players mp
        JOIN matches m ON m.id = mp.match_id AND NOT m.is_dev
        JOIN lobbies l ON l.id = m.lobby_id AND l.mode = 'friendly'
       WHERE mp.user_id = a.id AND m.started_at >= a.created_at AND m.started_at <= a.created_at + interval '1 day'
    `),
  },

  // ── Quizball Funnels & Acquisition (1650459) ──
  {
    id: '8967868', // Real signups over time (onboarded users)
    note: 'New accounts created each day that have finished onboarding; the database does not keep the time onboarding was finished.',
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH x AS (SELECT day, count(*) FILTER (WHERE onboarded)::int AS n FROM (${accounts(tx, ctx, f, t)}) a GROUP BY day)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, coalesce(x.n, 0)::int AS real_signups
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN x ON x.day = d::date
         ORDER BY d`;
    },
  },

  // ── Quizball Monetization (1650461) ──
  {
    id: '8967884', // Coins spent in the store per day
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH x AS (${storePurchases(tx, ctx, f, t)}),
             y AS (SELECT day, sum(cost)::int AS coins FROM x GROUP BY day)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, coalesce(y.coins, 0)::int AS coins_spent
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN y ON y.day = d::date
         ORDER BY d`;
    },
  },
  {
    id: '8967885', // Purchases over time
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH x AS (${storePurchases(tx, ctx, f, t)}),
             y AS (SELECT day, count(*)::int AS purchases, count(DISTINCT user_id)::int AS buyers FROM x GROUP BY day)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, coalesce(y.purchases, 0)::int AS purchases,
               coalesce(y.buyers, 0)::int AS unique_buyers
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN y ON y.day = d::date
         ORDER BY d`;
    },
  },
  {
    id: '8967886', // Top purchased items (last 30 days)
    run: (tx, ctx) => ranked(tx, tx`SELECT item AS label, id FROM (${storePurchases(tx, ctx, last31(), georgiaToday())}) x`,
      15, 'item_name', 'purchases'),
  },
];
