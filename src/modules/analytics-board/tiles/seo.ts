import type { Tx } from '../analytics-board.db.js';
import type { TileDef, TileRow } from '../analytics-board.types.js';
import { addDays, georgiaToday, weekStart } from '../analytics-board.days.js';
import { anonIdExpr, type Ctx, dayStart, realIdentity } from '../analytics-board.sql.js';

/**
 * PostHog dashboards "Football Quiz — SEO Campaign (Production)" (1915701) and "SEO Daily Command Center —
 * Production" (2047320), read from our own events table (analytics.events), which started collecting on 30 Nov 2026.
 *
 * Person, as PostHog merges them: an anonymous browser id that later sent $identify belongs to that member;
 * otherwise the member id, otherwise the browser id. filterTestAccounts: a person who is a staff, partner, bot or
 * internal account is left out.
 *
 * $virt_traffic_type / $virt_traffic_category are PostHog's user-agent classification ($raw_user_agent matched
 * against its built-in bot list in analytics.seo_traffic_category_v1): "Regular" = no rule matches. PostHog also matches crawler IP ranges; we never
 * store IPs, so that part is skipped. Server events and web events whose user agent was not kept count as Regular
 * (PostHog exempts server SDK events; posthog-js always sends a user agent, so a missing one was cut by our key cap).
 * AI categories (ai_search, ai_assistant) are AI agents' own user agents, not visitors referred by AI sites.
 */

type Frag = ReturnType<typeof realIdentity>;

const TRACKING_START = '2026-02-07';
const NOTE = 'PostHog history backfilled from 7 Feb 2026 (gap 25–30 Nov) plus our own tracking from 30 Nov 2026.';
const BOTS_NOTE = `${NOTE} Bots are recognised by user agent only (no IP-range check).`;
const SERVER_STEPS_NOTE = `${BOTS_NOTE} Onboarding and match start come from the server's record, not the browser's.`;

/** First Georgia day of a PostHog "-N d" range, never before tracking started. */
function since(days: number): string {
  const from = addDays(georgiaToday(), -days);
  return from < TRACKING_START ? TRACKING_START : from;
}

const UUID_RE = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const SEO_PAGES = '^/(?:(?:en|ka)(?:/football-quiz(?:/[^/?#]+)?)?|es(?:/quiz-de-futbol(?:/[^/?#]+)?)?)/?$';

function join(tx: Tx, parts: Frag[], sep: string): Frag {
  return parts.reduce((a, b) => tx`${a}${tx.unsafe(sep)}${b}`);
}

function and(tx: Tx, ...parts: Frag[]): Frag {
  return join(tx, parts, ' AND ');
}

const prodHost = (tx: Tx) => tx`e.host = 'quizball.io'`;
const prop = (tx: Tx, key: string, value: string) => tx`e.props->>${key} = ${value}`;
const propSet = (tx: Tx, key: string) => tx`e.props->>${key} IS NOT NULL`;
/** A numeric property; PostHog ignores non-numeric values in math and numeric filters. */
const num = (tx: Tx, key: string) =>
  tx`(CASE WHEN e.props->>${key} ~ '^-?[0-9]{1,15}(\\.[0-9]{1,15})?$' THEN (e.props->>${key})::float8 END)`;

const campaign = (tx: Tx) => and(tx, prodHost(tx), prop(tx, 'quiz_type', 'campaign'));
const googleOrganic = (tx: Tx) => and(tx, prodHost(tx), prop(tx, '$search_engine', 'google'));
const prodAccount = (tx: Tx) => prop(tx, 'environment', 'prod');
const guestGameView = (tx: Tx) => prop(tx, 'access_type', 'guest');

const regularUserAgent = (tx: Tx) =>
  tx`analytics.seo_traffic_category_v1((e.props->>'$raw_user_agent') COLLATE "C") = 'regular'`;

function browserLinks(tx: Tx, ctx: Ctx, from: string): Frag {
  const anon = anonIdExpr(tx, 'i', ctx);
  return tx`SELECT DISTINCT ON (${anon}) ${anon} AS anon, i.user_id::text AS person
              FROM analytics.events i
             WHERE i.event = '$identify' AND i.ts >= ${dayStart(tx, from)}
               AND i.user_id IS NOT NULL AND ${anon} IS NOT NULL
             ORDER BY ${anon}, i.ts`;
}

interface Match { event: string; where?: (tx: Tx) => Frag; traffic?: 'regular' | 'ai' }

interface Extract {
  /** Breakdown value, read from event alias e. */
  label?: ((tx: Tx) => Frag) | 'traffic_category';
  /** Numeric value for avg / p75, read from event alias e. */
  value?: (tx: Tx) => Frag;
}

/**
 * Tracked events in [from, to] (Georgia days) that match at least one of `ms`, one narrow row each: ts, day, person,
 * mask (bit i set when the event matches ms[i]), label, v. Event predicates use analytics.events columns. Traffic filters use the classified user agent. Persons whose account is staff, partner, bot or internal are left out (filterTestAccounts).
 * The user-agent rules run once per distinct user agent; persons are resolved only for matching events.
 */
function tracked(tx: Tx, ctx: Ctx, from: string, to: string, ms: readonly Match[], x: Extract = {}): Frag {
  // Push each event's cheap predicates into the scan. Only carry narrow match rows into
  // classification, without materializing the JSON payload of every pageview or match.
  const range = tx`e.ts >= ${dayStart(tx, from)} AND e.ts < ${dayStart(tx, to)} + interval '1 day'`;
  const allBits = 2 ** ms.length - 1;
  const bitsFor = (traffic: Match['traffic']) => ms.reduce((bits, m, i) => m.traffic === traffic ? bits | (1 << i) : bits, 0);
  const regularBits = bitsFor('regular');
  const aiBits = bitsFor('ai');
  const trafficLabel = x.label === 'traffic_category';
  const classify = Boolean(regularBits || aiBits || trafficLabel);
  // Group identical predicates (e.g. organic pageviews and unique visitors) into one scan.
  const scans = [...new Set(ms.map((m) => m.event))].map((event) => {
    const matches = ms.map((m, i) => ({ ...m, bit: 1 << i })).filter((m) => m.event === event);
    const where = [...new Set(matches.map((m) => m.where))];
    const eligible = where.includes(undefined) ? tx`true` : join(tx, where.map((f) => tx`(${f!(tx)})`), ' OR ');
    const mask = where.length === 1 ? tx`${matches.reduce((bits, m) => bits | m.bit, 0)}::int`
      : join(tx, matches.map((m) => tx`(CASE WHEN ${m.where ? m.where(tx) : tx`true`} THEN ${m.bit}::int ELSE 0 END)`), ' + ');
    // This predicate matches the covering index. These pageviews have already passed
    // the regular-traffic check, so they can share the NULL-UA (regular) path in m.
    const indexedOrganic = !trafficLabel && event === '$pageview'
      && matches.every((m) => m.where === googleOrganic && m.traffic === 'regular');
    const needUa = !indexedOrganic && (trafficLabel || matches.some((m) => m.traffic));
    return tx`SELECT e.ts, e.distinct_id, e.user_id, ${mask} AS mask,
                     ${needUa ? tx`(e.props->>'$raw_user_agent') COLLATE "C"` : tx`NULL::text`} AS ua,
                     ${typeof x.label === 'function' ? tx`(${x.label(tx)})::text` : tx`NULL::text`} AS label,
                     ${x.value ? tx`(${x.value(tx)})::float8` : tx`NULL::float8`} AS v
                FROM analytics.events e
               WHERE e.event = ${event} AND ${range} AND (${eligible})
                 ${indexedOrganic ? tx`AND ${regularUserAgent(tx)}` : tx``}`;
  });
  const categories = classify ? tx`categories AS MATERIALIZED (
    SELECT d.ua, analytics.seo_traffic_category_v1(d.ua) AS category
      FROM (SELECT DISTINCT ua FROM base WHERE ua IS NOT NULL) d
  ),` : tx``;
  const effectiveMask = classify ? tx`b.mask & (CASE
    WHEN coalesce(c.category, 'regular') = 'regular' THEN ${allBits & ~aiBits}::int
    WHEN c.category IN ('ai_search', 'ai_assistant') THEN ${allBits & ~regularBits}::int
    ELSE ${allBits & ~(regularBits | aiBits)}::int END)` : tx`b.mask`;
  return tx`
    WITH base AS (${join(tx, scans, ' UNION ALL ')}),
    ${categories}
    m AS (
      SELECT b.ts, b.distinct_id, b.user_id, ${effectiveMask} AS mask,
             ${trafficLabel ? tx`coalesce(c.category, 'regular')` : tx`b.label`} AS label, b.v
        FROM base b ${classify ? tx`LEFT JOIN categories c ON c.ua = b.ua` : tx``}
    ),
    l AS (${browserLinks(tx, ctx, from)})
    SELECT m.ts, (m.ts AT TIME ZONE 'Asia/Tbilisi')::date AS day, p.person, m.mask, m.label, m.v
      FROM m
      LEFT JOIN l ON l.anon = m.distinct_id
      CROSS JOIN LATERAL (SELECT coalesce(l.person, m.user_id::text, m.distinct_id) AS person) p
      LEFT JOIN users u ON u.id = (CASE WHEN p.person ~ ${UUID_RE} THEN p.person::uuid END)
     WHERE m.mask <> 0 AND (u.id IS NULL OR (${realIdentity(tx, 'u', ctx)}))`;
}

/** Group repeat visits before resolving browser ownership and checking the current account. */
async function organicDaily(tx: Tx, ctx: Ctx, from: string): Promise<TileRow[]> {
  const to = georgiaToday();
  const rows = await tx<{ day: string; views: number; visitors: number }[]>`
    WITH visits AS (
      SELECT (e.ts AT TIME ZONE 'Asia/Tbilisi')::date AS day, e.distinct_id, e.user_id, count(*) AS views
        FROM analytics.events e
       WHERE e.event = '$pageview' AND ${googleOrganic(tx)}
         AND ${regularUserAgent(tx)}
         AND e.ts >= ${dayStart(tx, from)} AND e.ts < ${dayStart(tx, to)} + interval '1 day'
       GROUP BY 1, 2, 3
    ), links AS (${browserLinks(tx, ctx, from)}), people AS (
      SELECT v.day, coalesce(l.person, v.user_id::text, v.distinct_id) AS person, sum(v.views) AS views
        FROM visits v LEFT JOIN links l ON l.anon = v.distinct_id
       GROUP BY 1, 2
    )
    SELECT to_char(p.day, 'YYYY-MM-DD') AS day, sum(p.views)::int AS views, count(*)::int AS visitors
      FROM people p LEFT JOIN users u ON u.id = CASE WHEN p.person ~ ${UUID_RE} THEN p.person::uuid END
     WHERE u.id IS NULL OR (${realIdentity(tx, 'u', ctx)})
     GROUP BY p.day`;
  const days = new Map(rows.map((row) => [row.day, row]));
  return buckets(from, to, false).map((day) => ({
    day,
    'Organic pageviews': days.get(day)?.views ?? 0,
    'Organic unique visitors': days.get(day)?.visitors ?? 0,
  }));
}

function buckets(from: string, to: string, week: boolean): string[] {
  const out: string[] = [];
  const end = week ? weekStart(to) : to;
  for (let d = week ? weekStart(from) : from; d <= end; d = addDays(d, week ? 7 : 1)) out.push(d);
  return out;
}

const pct = (n: number, of: number) => (of > 0 ? Math.round((1000 * n) / of) / 10 : null);

interface Series extends Match { name: string; math: 'total' | 'dau' }

/** One row per day from `from` to today, one column per series: event count (total) or distinct persons (dau). */
async function daily(tx: Tx, ctx: Ctx, from: string, series: Series[]): Promise<TileRow[]> {
  const to = georgiaToday();
  const out = await tx<{ s: number; day: string; n: number; u: number }[]>`
    SELECT s, to_char(x.day, 'YYYY-MM-DD') AS day, count(*)::int AS n, count(DISTINCT x.person)::int AS u
      FROM (${tracked(tx, ctx, from, to, series)}) x
      JOIN generate_series(0, ${series.length - 1}::int) s ON x.mask & (1 << s) <> 0
     GROUP BY 1, 2`;
  const got = new Map(out.map((r) => [`${r.s}|${r.day}`, r]));
  return buckets(from, to, false).map((day) => ({
    day,
    ...Object.fromEntries(series.map((s, i) => {
      const r = got.get(`${i}|${day}`);
      return [s.name, r ? (s.math === 'dau' ? r.u : r.n) : 0];
    })),
  }));
}

interface Breakdown extends Match, Extract {
  label: (tx: Tx) => Frag;
  math: 'total' | 'dau' | 'avg';
  limit: number;
  week?: boolean;
}

/**
 * One row per day (or Monday-based week) and one column per breakdown value: the `limit` biggest values over the
 * range, the rest merged into 'Other' (PostHog's breakdown limit). Empty when nothing was tracked.
 */
async function dailyBy(tx: Tx, ctx: Ctx, from: string, b: Breakdown): Promise<TileRow[]> {
  const to = georgiaToday();
  const rank = b.math === 'dau' ? tx`count(DISTINCT person)` : tx`count(*)`;
  const bucket = b.week ? tx`date_trunc('week', t.day)::date` : tx`t.day`;
  const out = await tx<{ bucket: string; label: string; rk: number; n: number; u: number; avg: number | null }[]>`
    WITH x AS (SELECT ${bucket} AS bucket, coalesce(t.label, 'None') AS label, t.person, t.v
                 FROM (${tracked(tx, ctx, from, to, [b], b)}) t),
         r AS (SELECT label, row_number() OVER (ORDER BY ${rank} DESC, label)::int AS rk FROM x GROUP BY label)
    SELECT to_char(x.bucket, 'YYYY-MM-DD') AS bucket, CASE WHEN r.rk <= ${b.limit} THEN x.label ELSE 'Other' END AS label,
           least(r.rk, ${b.limit} + 1) AS rk, count(*)::int AS n, count(DISTINCT x.person)::int AS u,
           round(avg(x.v)::numeric, 1)::float8 AS avg
      FROM x JOIN r USING (label) GROUP BY 1, 2, 3`;
  if (out.length === 0) return [];
  const order = new Map<string, number>();
  for (const r of out) order.set(r.label, r.rk);
  const labels = [...order.entries()].sort((a, c) => a[1] - c[1]).map(([l]) => l);
  const got = new Map(out.map((r) => [`${r.bucket}|${r.label}`, r]));
  const xCol = b.week ? 'week' : 'day';
  return buckets(from, to, Boolean(b.week)).map((d) => ({
    [xCol]: d,
    ...Object.fromEntries(labels.map((l) => {
      const r = got.get(`${d}|${l}`);
      if (b.math === 'avg') return [l, r?.avg ?? null];
      return [l, r ? (b.math === 'dau' ? r.u : r.n) : 0];
    })),
  }));
}

interface Table extends Match, Extract {
  label: NonNullable<Extract['label']>;
  math: 'total' | 'dau' | 'p75';
  limit: number;
  labelCol: string;
  valueCol: string;
  /** Decimal places for p75 values. */
  digits?: number;
  /** Add how many events each row is computed from. */
  samples?: boolean;
}

/**
 * PostHog's table display: one row per breakdown value with the series aggregated over the whole range (dau =
 * distinct persons over the range), the `limit` biggest values then 'Other'.
 */
async function table(tx: Tx, ctx: Ctx, from: string, t: Table): Promise<TileRow[]> {
  const agg = t.math === 'total' ? tx`count(*)::float8`
    : t.math === 'dau' ? tx`count(DISTINCT x.person)::float8`
    : tx`round((percentile_cont(0.75) WITHIN GROUP (ORDER BY x.v))::numeric, ${t.digits ?? 0}::int)::float8`;
  // A percentile only uses the values that parsed; say how many those were.
  const samples = t.math === 'total' || t.math === 'dau' ? tx`count(*)` : tx`count(x.v)`;
  const out = await tx<{ label: string; value: number | null; samples: number }[]>`
    WITH x AS (SELECT coalesce(t.label, 'None') AS label, t.person, t.v FROM (${tracked(tx, ctx, from, georgiaToday(), [t], t)}) t),
         g AS (SELECT x.label, ${agg} AS value FROM x GROUP BY x.label),
         r AS (SELECT label, row_number() OVER (ORDER BY value DESC NULLS LAST, label)::int AS rk FROM g)
    SELECT CASE WHEN r.rk <= ${t.limit} THEN x.label ELSE 'Other' END AS label, ${agg} AS value, ${samples}::int AS samples
      FROM x JOIN r USING (label)
     GROUP BY 1
     ORDER BY min(r.rk) > ${t.limit}, 2 DESC NULLS LAST, 1`;
  return out.map((r) => ({
    [t.labelCol]: r.label,
    [t.valueCol]: r.value,
    ...(t.samples ? { samples: r.samples } : {}),
  }));
}

interface Step extends Match { name: string }

/**
 * PostHog's ordered funnel: a person enters on a step-1 event in the range and reaches each next step with a later
 * event (in the range) within `windowDays` of that entry; each person counts once, at the furthest step any of their
 * entries reached. Rows: step, users, conversion_pct (% of step 1). With `by`, the entry event's value splits the
 * funnel (PostHog's step-0 attribution; the `limit` values with most step-1 persons, then 'Other').
 * Postgres plans the step-by-step joins as nested loops over CTEs, so the walk runs here on each person's events.
 */
async function funnel(
  tx: Tx, ctx: Ctx, from: string, steps: Step[], windowDays: number,
  by?: { label: (tx: Tx) => Frag; col: string; limit: number },
): Promise<TileRow[]> {
  const rows = await tx<{ person: string; ts: number[]; mask: number[]; label: (string | null)[] }[]>`
    SELECT t.person, array_agg(extract(epoch FROM t.ts)::float8 ORDER BY t.ts) AS ts,
           array_agg(t.mask ORDER BY t.ts) AS mask, array_agg(t.label ORDER BY t.ts) AS label
      FROM (${tracked(tx, ctx, from, georgiaToday(), steps, by ? { label: by.label } : {})}) t
     GROUP BY t.person HAVING bool_or((t.mask & 1) <> 0)`;
  const n = steps.length;
  const window = windowDays * 86_400;
  // Per person: the furthest step reached (1-based) for each entry label ('' without a breakdown).
  const perPerson = rows.map((r) => {
    const len = r.ts.length;
    // next[k][i]: first index >= i whose event matches step k (len when none).
    const next = Array.from({ length: n }, () => new Int32Array(len + 1).fill(len));
    for (let k = 0; k < n; k += 1) {
      for (let i = len - 1; i >= 0; i -= 1) next[k][i] = (r.mask[i] & (1 << k)) !== 0 ? i : next[k][i + 1];
    }
    const best = new Map<string, number>();
    for (let i = next[0][0]; i < len; i = next[0][i + 1]) {
      const deadline = r.ts[i] + window;
      let level = 1;
      let at = i;
      for (let k = 1; k < n; k += 1) {
        const j = next[k][at + 1];
        if (j >= len || r.ts[j] > deadline) break;
        level += 1;
        at = j;
      }
      const label = by ? (r.label[i] ?? 'None') : '';
      best.set(label, Math.max(best.get(label) ?? 0, level));
    }
    return best;
  });
  const count = (levels: number[]) => {
    const users = new Array<number>(n).fill(0);
    for (const level of levels) for (let k = 0; k < level; k += 1) users[k] += 1;
    return users;
  };
  const rowsOf = (users: number[], label?: string) => users.map((u, k) => ({
    step: steps[k].name, ...(by && label !== undefined ? { [by.col]: label } : {}), users: u, conversion_pct: pct(u, users[0]),
  }));

  if (!by) return rowsOf(count(perPerson.map((b) => b.get('') ?? 0)));

  const entered = new Map<string, number>();
  for (const b of perPerson) for (const label of b.keys()) entered.set(label, (entered.get(label) ?? 0) + 1);
  const ranked = [...entered.entries()].sort((a, c) => c[1] - a[1] || a[0].localeCompare(c[0])).map(([l]) => l);
  const top = ranked.slice(0, by.limit);
  const out = top.flatMap((label) => rowsOf(count(perPerson.map((b) => b.get(label) ?? 0)), label));
  if (ranked.length > by.limit) {
    // 'Other' counts each person once, at their best over all the merged values.
    const kept = new Set(top);
    const other = perPerson.map((b) => Math.max(0, ...[...b].filter(([l]) => !kept.has(l)).map(([, v]) => v)));
    out.push(...rowsOf(count(other), 'Other'));
  }
  return out;
}

const p75 = (id: string, metric: 'LCP' | 'INP' | 'CLS', digits: number): TileDef => ({
  id,
  note: `${BOTS_NOTE} SEO pages: localized homepages and the football-quiz / quiz-de-futbol hubs and quizzes.`,
  run: (tx, ctx) => table(tx, ctx, since(14), {
    event: '$web_vitals',
    traffic: 'regular', where: (t) => and(t, prodHost(t), t`e.path ~ ${SEO_PAGES}`, propSet(t, `$web_vitals_${metric}_value`)),
    label: (t) => t`e.path`,
    value: (t) => num(t, `$web_vitals_${metric}_value`),
    math: 'p75', digits, limit: 15, labelCol: 'route', valueCol: `p75_${metric.toLowerCase()}${metric === 'CLS' ? '' : '_ms'}`, samples: true,
  }),
});

export const seoTiles: TileDef[] = [
  // ── Football Quiz — SEO Campaign (Production) (1915701) ──
  {
    id: '10963142', // Quiz completion to account — matched people
    note: SERVER_STEPS_NOTE,
    run: (tx, ctx) => funnel(tx, ctx, since(30), [
      { name: 'campaign_quiz_page_view', event: 'campaign_quiz_page_view', traffic: 'regular', where: campaign },
      { name: 'quiz_start', event: 'quiz_start', traffic: 'regular', where: campaign },
      { name: 'quiz_complete', event: 'quiz_complete', traffic: 'regular', where: campaign },
      { name: 'signup_click', event: 'signup_click', traffic: 'regular', where: campaign },
      { name: 'auth_started', event: 'auth_started', traffic: 'regular', where: prodHost },
      { name: 'account_created', event: 'account_created', where: prodAccount },
      { name: 'onboarding_completed', event: 'onboarding_completed' },
      { name: 'match_started', event: 'match_started' },
    ], 7),
  },
  {
    id: '10962832', // Production hub → quiz click-through
    note: NOTE,
    run: (tx, ctx) => funnel(tx, ctx, since(30), [
      { name: 'Hub viewed', event: 'campaign_quiz_hub_view', where: campaign },
      { name: 'Quiz card clicked', event: 'campaign_quiz_hub_click', where: campaign },
    ], 1),
  },
  {
    id: '10512460', // Visual campaign engagement funnel — production (30 days)
    note: NOTE,
    run: (tx, ctx) => funnel(tx, ctx, since(30), [
      { name: 'Quiz viewed', event: 'campaign_quiz_page_view', where: campaign },
      { name: 'Quiz started', event: 'quiz_start', where: campaign },
      { name: 'Quiz completed', event: 'quiz_complete', where: campaign },
      { name: 'Signup clicked', event: 'signup_click', where: (t) => and(t, campaign(t), prop(t, 'source', 'campaign_quiz')) },
    ], 30),
  },
  {
    id: '10512461', // Production campaign traffic by quiz
    note: NOTE,
    run: (tx, ctx) => dailyBy(tx, ctx, since(30), {
      event: 'campaign_quiz_page_view', where: campaign, label: (t) => t`e.props->>'quiz_slug'`, math: 'total', limit: 25,
    }),
  },
  {
    id: '10512493', // Production quiz completions by quiz
    note: NOTE,
    run: (tx, ctx) => dailyBy(tx, ctx, since(30), {
      event: 'quiz_complete', where: campaign, label: (t) => t`e.props->>'quiz_slug'`, math: 'total', limit: 25,
    }),
  },
  {
    id: '10962827', // Production average quiz score by quiz
    note: `${NOTE} Average score % per day; empty days have no value.`,
    run: (tx, ctx) => dailyBy(tx, ctx, since(30), {
      event: 'quiz_complete', where: campaign, label: (t) => t`e.props->>'quiz_slug'`,
      math: 'avg', value: (t) => num(t, 'score_percent'), limit: 25,
    }),
  },
  {
    id: '10512492', // Production signup clicks by CTA placement
    note: NOTE,
    run: (tx, ctx) => dailyBy(tx, ctx, since(30), {
      event: 'signup_click', where: (t) => and(t, campaign(t), prop(t, 'source', 'campaign_quiz')),
      label: (t) => t`e.props->>'placement'`, math: 'total', limit: 25,
    }),
  },
  {
    id: '10962828', // Production campaign accounts created by quiz
    note: NOTE,
    run: (tx, ctx) => dailyBy(tx, ctx, since(30), {
      event: 'account_created',
      where: (t) => and(t, prop(t, 'source', 'campaign_quiz'), propSet(t, 'quiz_slug'), propSet(t, 'campaign_conversion_id')),
      label: (t) => t`e.props->>'quiz_slug'`, math: 'total', limit: 25,
    }),
  },
  {
    id: '10962829', // Production campaign traffic by referrer
    note: NOTE,
    run: (tx, ctx) => dailyBy(tx, ctx, since(30), {
      event: 'campaign_quiz_page_view', where: campaign, label: (t) => t`e.referring_domain`, math: 'total', limit: 25,
    }),
  },
  {
    id: '10962830', // Production campaign traffic by device
    note: NOTE,
    run: (tx, ctx) => dailyBy(tx, ctx, since(30), {
      event: 'campaign_quiz_page_view', where: campaign, label: (t) => t`e.device_type`, math: 'total', limit: 25,
    }),
  },
  {
    id: '10962831', // Production campaign traffic by country
    note: NOTE,
    run: (tx, ctx) => table(tx, ctx, since(30), {
      event: 'campaign_quiz_page_view', where: campaign, label: (t) => t`coalesce(e.country, 'Unknown')`,
      math: 'total', limit: 250, labelCol: 'country', valueCol: 'page_views',
    }),
  },
  {
    id: '11456298', // AI referral visitors — production
    note: `${BOTS_NOTE} As in PostHog, "AI" means AI agents' own user agents (ChatGPT-User, Perplexity-User…), not visitors referred by AI sites.`,
    run: (tx, ctx) => dailyBy(tx, ctx, since(90), {
      event: '$pageview', traffic: 'ai', where: prodHost, label: (t) => t`e.referring_domain`, math: 'dau', limit: 20, week: true,
    }),
  },
  {
    id: '11456299', // AI referral → account funnel — production
    note: `${BOTS_NOTE} As in PostHog, "AI" means AI agents' own user agents, not visitors referred by AI sites.`,
    run: (tx, ctx) => funnel(tx, ctx, since(90), [
      { name: 'AI landing', event: '$pageview', traffic: 'ai', where: prodHost },
      { name: 'Quiz started', event: 'quiz_start' },
      { name: 'Quiz completed', event: 'quiz_complete' },
      { name: 'Signup reached', event: 'signup_page_view' },
      { name: 'Authentication started', event: 'auth_started' },
      { name: 'Account created', event: 'account_created' },
    ], 30),
  },
  {
    id: '11456300', // Site-wide traffic by category (crawler visibility) — ALL of quizball.io
    note: BOTS_NOTE,
    run: (tx, ctx) => table(tx, ctx, since(90), {
      event: '$pageview', where: prodHost, label: 'traffic_category', math: 'total', limit: 20,
      labelCol: 'traffic_category', valueCol: 'pageviews',
    }),
  },

  // ── SEO Daily Command Center — Production (2047320) ──
  {
    id: '11459126', // Google organic traffic — daily production
    note: `${BOTS_NOTE} No previous-period comparison yet.`,
    run: (tx, ctx) => organicDaily(tx, ctx, since(30)),
  },
  {
    id: '11459207', // Signup stages — raw daily production totals
    note: BOTS_NOTE,
    run: (tx, ctx) => daily(tx, ctx, since(30), [
      { name: 'Campaign CTA clicks', event: 'signup_click',
        traffic: 'regular', where: (t) => and(t, prodHost(t), prop(t, 'source', 'campaign_quiz')), math: 'total' },
      { name: 'Signup tab views (not all panels)', event: 'signup_page_view', traffic: 'regular', where: prodHost, math: 'total' },
      { name: 'Auth attempts (new + returning)', event: 'auth_started', traffic: 'regular', where: prodHost, math: 'total' },
      { name: 'Accounts created', event: 'account_created', where: prodAccount, math: 'total' },
    ]),
  },
  {
    id: '11459208', // Signup-tab visitors → account — historical coverage
    note: BOTS_NOTE,
    run: (tx, ctx) => funnel(tx, ctx, since(30), [
      { name: 'Signup tab viewed (historical coverage)', event: 'signup_page_view', traffic: 'regular', where: prodHost },
      { name: 'Authentication attempted — any tab', event: 'auth_started', traffic: 'regular', where: prodHost },
      { name: 'Account created', event: 'account_created', where: prodAccount },
    ], 7),
  },
  {
    id: '11459131', // Google organic → free quiz → signup CTA → account
    note: BOTS_NOTE,
    run: (tx, ctx) => funnel(tx, ctx, since(30), [
      { name: 'Google organic visit', event: '$pageview', traffic: 'regular', where: googleOrganic },
      { name: 'Free SEO quiz started', event: 'quiz_start', traffic: 'regular', where: (t) => and(t, prodHost(t), prop(t, 'quiz_type', 'campaign')) },
      { name: 'Campaign signup CTA clicked', event: 'signup_click',
        traffic: 'regular', where: (t) => and(t, prodHost(t), prop(t, 'source', 'campaign_quiz')) },
      { name: 'New account', event: 'account_created', where: prodAccount },
    ], 7),
  },
  {
    id: '11459127', // Organic visitors by URL language — daily
    note: BOTS_NOTE,
    run: (tx, ctx) => daily(tx, ctx, since(30), [
      { name: 'English organic visitors', event: '$pageview', traffic: 'regular', where: (t) => and(t, googleOrganic(t), t`e.path ~ '^/en(?:/|$)'`), math: 'dau' },
      { name: 'Spanish organic visitors', event: '$pageview', traffic: 'regular', where: (t) => and(t, googleOrganic(t), t`e.path ~ '^/es(?:/|$)'`), math: 'dau' },
      { name: 'Georgian organic visitors', event: '$pageview', traffic: 'regular', where: (t) => and(t, googleOrganic(t), t`e.path ~ '^/ka(?:/|$)'`), math: 'dau' },
    ]),
  },
  {
    id: '11459130', // Google organic visitors by country — 30 days
    note: `${BOTS_NOTE} Each visitor is counted once over the 30 days.`,
    run: (tx, ctx) => table(tx, ctx, since(30), {
      event: '$pageview', traffic: 'regular', where: googleOrganic, label: (t) => t`coalesce(e.country, 'Unknown')`,
      math: 'dau', limit: 15, labelCol: 'country', valueCol: 'organic_unique_visitors',
    }),
  },
  {
    id: '11459128', // Organic visitors across SEO pages — 30 days
    note: `${BOTS_NOTE} Each visitor is counted once per page over the 30 days.`,
    run: (tx, ctx) => table(tx, ctx, since(30), {
      event: '$pageview', traffic: 'regular', where: (t) => and(t, googleOrganic(t), t`e.path ~ ${SEO_PAGES}`), label: (t) => t`e.path`,
      math: 'dau', limit: 20, labelCol: 'page', valueCol: 'organic_visitors',
    }),
  },
  p75('11459132', 'LCP', 0), // SEO pages p75 LCP by route — 14 days
  p75('11459134', 'INP', 0), // SEO pages p75 INP by route — 14 days
  p75('11459135', 'CLS', 3), // SEO pages p75 CLS by route — 14 days
  {
    id: '11459136', // Production API 5xx errors by endpoint — 7 days
    note: BOTS_NOTE,
    run: (tx, ctx) => table(tx, ctx, since(7), {
      event: 'api_error', traffic: 'regular', where: (t) => and(t, prodHost(t), t`${num(t, 'status')} > 499`),
      label: (t) => t`e.props->>'endpoint'`, math: 'total', limit: 10, labelCol: 'endpoint', valueCol: 'server_errors',
    }),
  },
  {
    id: '11627699', // Google organic → new account → match — overall
    note: SERVER_STEPS_NOTE,
    run: (tx, ctx) => funnel(tx, ctx, since(30), [
      { name: 'Google organic visit', event: '$pageview', traffic: 'regular', where: googleOrganic },
      { name: 'New account', event: 'account_created', where: prodAccount },
      { name: 'First observed match after signup', event: 'match_started' },
    ], 7),
  },
  {
    id: '12056321', // Guest play → account funnel — production (30 days)
    note: NOTE,
    run: (tx, ctx) => funnel(tx, ctx, since(30), [
      { name: 'Guest viewed a game', event: 'game_view', where: guestGameView },
      { name: 'Started playing', event: 'game_start' },
      { name: 'Finished a game', event: 'game_complete' },
      { name: 'Saw sign-up panel', event: 'auth_panel_shown' },
      { name: 'Created account', event: 'account_created' },
    ], 7),
  },
  {
    id: '12056322', // Guest play → account by game — production (30 days)
    note: NOTE,
    run: (tx, ctx) => funnel(tx, ctx, since(30), [
      { name: 'Guest viewed a game', event: 'game_view', where: guestGameView },
      { name: 'Started playing', event: 'game_start' },
      { name: 'Finished a game', event: 'game_complete' },
      { name: 'Created account', event: 'account_created' },
    ], 7, { label: (t) => t`e.props->>'mode_id'`, col: 'game', limit: 12 }),
  },
  {
    id: '12056336', // Guest visitors vs new accounts — daily production
    note: NOTE,
    run: (tx, ctx) => daily(tx, ctx, since(30), [
      { name: 'Guests viewing games', event: 'game_view', where: guestGameView, math: 'dau' },
      { name: 'New accounts', event: 'account_created', math: 'dau' },
    ]),
  },
  {
    id: '12056337', // Guest → account conversion rate — daily production
    note: `${NOTE} New accounts as a % of guests who viewed a game that day (0 on days without guests).`,
    async run(tx, ctx) {
      const rows = await daily(tx, ctx, since(30), [
        { name: 'accounts', event: 'account_created', math: 'dau' },
        { name: 'guests', event: 'game_view', where: guestGameView, math: 'dau' },
      ]);
      return rows.map((r) => ({ day: r.day, 'Guest → account rate %': pct(Number(r.accounts), Number(r.guests)) ?? 0 }));
    },
  },
];
