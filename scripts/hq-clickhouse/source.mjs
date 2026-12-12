import { hasTableDerby, realIdentity } from '../../src/modules/analytics-board/analytics-board.sql.ts';
import { georgiaToday, addDays } from '../../src/modules/analytics-board/analytics-board.days.ts';
import { seoTiles } from '../../src/modules/analytics-board/tiles/seo.ts';
import { tableDerbyTiles } from '../../src/modules/analytics-board/tiles/table-derby.ts';

const seoPages = '^/(?:(?:en|ka)(?:/football-quiz(?:/[^/?#]+)?)?|es(?:/quiz-de-futbol(?:/[^/?#]+)?)?)/?$';
const numeric = /^-?[0-9]{1,15}(\.[0-9]{1,15})?$/;
const limit = 10000;

// Only for the small staging dataset. Read one consistent window with hard
// limits. Production needs a separate incremental ingest and reconciliation.
export async function project(tx, ctx) {
  const [{ now }] = await tx`select now() as now`;
  const today = georgiaToday(now);
  const from = addDays(today, -90);
  const events = await tx`
    SELECT (extract(epoch FROM ts)*1000000)::bigint::text AS ts, event AS kind,
      distinct_id AS browser, user_id AS account, anon_distinct_id AS anon,
      coalesce(host='quizball.io',false) AS site, coalesce(host='quizball.io' AND props->>'quiz_type'='campaign',false) AS campaign,
      coalesce(props->>'source'='campaign_quiz',false) AS cta, coalesce(props->>'environment'='prod',false) AS prod,
      props->>'campaign_conversion_id' IS NOT NULL AS converted, coalesce(props->>'$search_engine'='google',false) AS google,
      coalesce(analytics.seo_traffic_category_v1((props->>'$raw_user_agent') COLLATE "C"),'regular') AS category,
      coalesce(substring(path from '^/(en|es|ka)(?:/|$)'),'') AS lang,
      CASE WHEN path ~ ${seoPages} THEN path END AS route, coalesce(country,'Unknown') AS country,
      CASE WHEN event IN ('account_created','campaign_quiz_page_view','quiz_complete') THEN props->>'quiz_slug' END AS slug,
      CASE WHEN event='$pageview' THEN referring_domain END AS domain,
      CASE WHEN event='api_error' THEN props->>'endpoint' END AS endpoint,
      props->>'status' AS status, props->>'$web_vitals_LCP_value' AS lcp,
      props->>'$web_vitals_INP_value' AS inp, props->>'$web_vitals_CLS_value' AS cls
    FROM analytics.events WHERE ts >= (${from}::date::timestamp AT TIME ZONE 'Asia/Tbilisi')
      AND event IN ('$identify','$pageview','$web_vitals','campaign_quiz_page_view','quiz_start',
      'quiz_complete','signup_click','auth_started','account_created','onboarding_completed','match_started',
      'campaign_quiz_hub_view','campaign_quiz_hub_click','api_error')
    LIMIT ${limit + 1}`;
  if (events.length > limit) throw Error('Staging event budget exceeded');
  const keys = new Map();
  const ordinal = (value) => {
    if (value == null) return 0;
    if (!keys.has(value)) keys.set(value, keys.size + 1);
    return keys.get(value);
  };
  const links = new Map();
  for (const e of events) {
    e.browser = ordinal(e.browser);
    e.account = ordinal(e.account);
    e.anon = ordinal(e.anon);
    if (e.kind === '$identify' && e.anon && e.account) {
      const key = e.anon + '/' + e.ts;
      if (links.has(key) && links.get(key) !== e.account) throw Error('Ambiguous browser link');
      links.set(key, e.account);
    }
    e.server_error = numeric.test(e.status) && Number(e.status) > 499;
    delete e.status;
    for (const m of ['lcp', 'inp', 'cls']) {
      if (e[m] !== null && !numeric.test(e[m])) e[m] = '';
    }
  }
  const ids = [...keys.keys()].filter((s) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s));
  const excluded = ids.length
    ? await tx`SELECT u.id FROM users u WHERE u.id = ANY(${ids}::uuid[])
    AND (${realIdentity(tx, 'u', ctx)}) IS NOT TRUE`
    : [];
  const blocked = excluded.map((r) => ({ account: ordinal(r.id) }));
  // Sort the bounded dictionary once under the same collation as the board.
  // Include the fallback before tokenizing, without converting absent slugs
  // to non-null values in filters that require a real quiz_slug.
  const labels = ['route', 'country', 'slug', 'domain', 'endpoint'];
  const values = new Set(['None', 'Other']);
  for (const e of events) for (const field of labels) if (e[field] != null) values.add(e[field]);
  const ordered = await tx`SELECT label FROM unnest(${[...values]}::text[]) AS t(label) ORDER BY label`;
  const dictionary = { labels, values: ordered.map((r) => r.label) };

  const derbyAvailable = await hasTableDerby(tx);
  const derby = derbyAvailable
    ? await tx`SELECT to_char(day,'YYYY-MM-DD') AS day,total_users,new_users,active_users,active_7d,active_30d,matches,
      to_char(updated_at AT TIME ZONE 'Asia/Tbilisi','YYYY-MM-DD HH24:MI') AS synced_at
    FROM partner_daily_stats WHERE partner='table-derby' ORDER BY day DESC LIMIT 31`
    : [];
  if (derby.length === 31 && derby.at(-1).day > addDays(today, -29)) throw Error('Unexpected future partner days');
  return { today, computedAt: now.toISOString(), events, blocked, derby, derbyAvailable, dictionary };
}

export async function reference(tx, ctx, ids) {
  const defs = [...seoTiles, ...tableDerbyTiles];
  const rows = {};
  for (const id of ids) rows[id] = [...(await defs.find((t) => t.id === id).run(tx, ctx))].map((r) => ({ ...r }));
  return rows;
}
