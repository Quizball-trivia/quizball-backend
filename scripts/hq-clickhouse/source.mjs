import { channel, conversionSource } from './conversions.mjs';
import { activitySource } from './activity-source.mjs';
import { eventsMiscTiles } from '../../src/modules/analytics-board/tiles/events-misc.ts';
import { hasTableDerby } from '../../src/modules/analytics-board/analytics-board.sql.ts';
import { georgiaToday, addDays } from '../../src/modules/analytics-board/analytics-board.days.ts';
import { seoTiles } from '../../src/modules/analytics-board/tiles/seo.ts';
import { tableDerbyTiles } from '../../src/modules/analytics-board/tiles/table-derby.ts';

const seoPages = '^/(?:(?:en|ka)(?:/football-quiz(?:/[^/?#]+)?)?|es(?:/quiz-de-futbol(?:/[^/?#]+)?)?)/?$';
const numeric = /^-?[0-9]{1,15}(\.[0-9]{1,15})?$/;
const limit = 10000;

// Only for the small staging dataset. Read one consistent window with hard
// limits. Production needs a separate incremental ingest and reconciliation.
export async function project(tx, ctx) {
  const [{ now, micros }] = await tx`select now() as now, (extract(epoch FROM now())*1000000)::bigint::text AS micros`;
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
      CASE WHEN event='auth_started' THEN browser END AS agent,
      CASE WHEN props->>'method' IN ('google','facebook','email') THEN props->>'method' ELSE '' END AS method,
      CASE WHEN event='$pageview' THEN lower(coalesce(nullif(props->>'utm_source',''),nullif(props->>'$session_entry_utm_source',''),'')) END AS utm,
      CASE WHEN event='$pageview' THEN lower(coalesce(nullif(referring_domain,''),nullif(props->>'$session_entry_referring_domain',''),'')) END AS ref,
      CASE WHEN event='partner_request_refused' AND props->>'partner_slug'='freecroco'
        AND props->>'partner_environment'='production' THEN coalesce(props->>'reason','unknown') END AS refusal,
      coalesce(props->>'reason'='existing_session',false) AS existing,
      props->>'status' AS status, props->>'$web_vitals_LCP_value' AS lcp,
      props->>'$web_vitals_INP_value' AS inp, props->>'$web_vitals_CLS_value' AS cls
    FROM analytics.events WHERE ts >= (${from}::date::timestamp AT TIME ZONE 'Asia/Tbilisi')
      AND event IN ('$identify','$pageview','$web_vitals','campaign_quiz_page_view','quiz_start',
      'quiz_complete','signup_click','auth_started','account_created','onboarding_completed','match_started',
      'campaign_quiz_hub_view','campaign_quiz_hub_click','api_error','store_viewed','purchase_modal_opened',
      'item_purchased','socket_reconnected','mobile_verification_failed','ranked_queue_join_ignored','partner_request_refused',
      'friend_lobby_invite_sent','friend_lobby_invite_accepted','matchmaking_started','matchmaking_human_found','purchase_cancelled')
    LIMIT ${limit + 1}`;
  if (events.length > limit) throw Error('Staging event budget exceeded');
  const keys = new Map();
  const ordinal = (value) => {
    if (value == null) return 0;
    if (!keys.has(value)) keys.set(value, keys.size + 1);
    return keys.get(value);
  };
  const activity = await activitySource(tx, ctx, today, events, keys, ordinal);
  const conversions = await conversionSource(tx, ctx, today, ordinal);
  const links = new Map();
  for (const e of events) {
    if (e.kind === '$identify' && e.anon && e.account) {
      const key = e.anon + '/' + e.ts;
      if (links.has(key) && links.get(key) !== e.account) throw Error('Ambiguous browser link');
      links.set(key, e.account);
    }
    e.channel = e.kind === '$pageview' ? channel(e.utm, e.ref) : null;
    delete e.utm;
    delete e.ref;
    e.server_error = numeric.test(e.status) && Number(e.status) > 499;
    delete e.status;
    for (const m of ['lcp', 'inp', 'cls']) {
      if (e[m] !== null && !numeric.test(e[m])) e[m] = '';
    }
  }
  // Sort the bounded dictionary once under the same collation as the board.
  // Include the fallback before tokenizing, without converting absent slugs
  // to non-null values in filters that require a real quiz_slug.
  const labels = ['route', 'country', 'slug', 'domain', 'endpoint', 'agent', 'refusal', 'channel'];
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
  return {
    today,
    computedAt: now.toISOString(),
    events,
    conversions,
    ...activity,
    micros,
    derby,
    derbyAvailable,
    dictionary,
  };
}

export async function reference(tx, ctx, ids) {
  const { extraDbTiles } = await import(
    new URL('../../src/modules/analytics-board/tiles/extra-db.ts', import.meta.url).href
  );
  const defs = [...seoTiles, ...tableDerbyTiles, ...eventsMiscTiles, ...extraDbTiles];
  const rows = {};
  for (const id of ids) {
    const start = performance.now();
    try {
      rows[id] = [...(await defs.find((t) => t.id === id).run(tx, ctx))].map((r) => ({ ...r }));
    } finally {
      const elapsed = Math.round(performance.now() - start);
      if (elapsed > 750) console.error('Reference tile', id, elapsed, 'ms');
    }
  }
  return rows;
}
