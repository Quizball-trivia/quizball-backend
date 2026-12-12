import { activityQueries } from './activity.mjs';
// One SSH session, no exposed ClickHouse ports. Session tables disappear on
// disconnect. Each run replaces the whole bounded staging window, so retries
// and late commits cannot double count or leave a partially inserted batch.
import { spawnSync } from 'node:child_process';
import { addDays, weekStart } from '../../src/modules/analytics-board/analytics-board.days.ts';

export function compute({ today, events, blocked, derby, accounts, games, sessions, micros, conversions }, host) {
  if (!/^\d{4}-\d\d-\d\d$/.test(today) || !/^[\w.@-]+$/.test(host) || host.startsWith('-'))
    throw Error('Invalid inputs');
  const end = `toDate('${today}')`;
  // Labels can include arbitrary client text. Use per-run, byte-ordered
  // tokens so no paths, endpoints or referrers reach the remote client.
  const labels = ['route', 'country', 'slug', 'domain', 'endpoint', 'agent', 'refusal', 'channel'];
  const values = [...new Set(events.flatMap((e) => labels.map((key) => e[key])).filter((v) => v != null))];
  values.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const tokens = new Map(values.map((v, i) => [v, '#' + String(i).padStart(6, '0')]));
  const reverse = new Map([...tokens].map(([v, k]) => [k, v]));
  function decode(label) {
    return reverse.get(label) ?? label;
  }
  events = events.map((e) => ({ ...e, ...Object.fromEntries(labels.map((k) => [k, tokens.get(e[k]) ?? null])) }));
  const sql = [];
  const output = {};
  function table(name, schema, rows) {
    sql.push(`CREATE TEMPORARY TABLE ${name} (${schema});`);
    if (rows.length)
      sql.push(`INSERT INTO ${name} FORMAT JSONEachRow\n${rows.map((r) => JSON.stringify(r)).join('\n')}\n\n`);
  }
  function query(id, select, format = (rows) => rows) {
    output[id] = format;
    sql.push(`SELECT '${id}' AS tile_id, * FROM (${select}) FORMAT JSONEachRow;`);
  }
  table(
    'events',
    `ts Int64, kind String, browser UInt32, account UInt32, anon UInt32, owner UInt32, agent Nullable(String), refusal Nullable(String), existing Bool, method String, channel Nullable(String),
    site Bool, campaign Bool, cta Bool, prod Bool, converted Bool, google Bool,
    category String, lang String, route Nullable(String), country String, slug Nullable(String),
    domain Nullable(String), endpoint Nullable(String), server_error Bool,
    lcp Nullable(String), inp Nullable(String), cls Nullable(String)`,
    events,
  );
  table('blocked', 'account UInt32', blocked);
  table(
    'derby',
    `day Date, total_users UInt32, new_users UInt32, active_users UInt32,
    active_7d UInt32, active_30d UInt32, matches UInt32, synced_at String`,
    derby,
  );
  for (const days of [7, 14, 30, 90]) {
    sql.push(`CREATE TEMPORARY TABLE e${days} AS
      WITH scoped AS (SELECT *, toDate(fromUnixTimestamp64Micro(ts, 'Asia/Tbilisi')) AS day
                        FROM events WHERE day >= ${end} - ${days}),
        links AS (SELECT anon, argMin(account, ts) AS linked FROM scoped
                  WHERE kind = '$identify' AND account != 0 AND anon != 0 GROUP BY anon)
      SELECT e.*, multiIf(linked != 0, linked, account != 0, account, browser) AS person,
             category = 'regular' AS regular, site AND google AND regular AND kind = '$pageview' AS organic
      FROM scoped e LEFT JOIN links l ON l.anon = e.browser
      WHERE day <= ${end} AND kind != '$identify' AND person NOT IN (SELECT account FROM blocked);`);
  }
  const days = (n, f) => Array.from({ length: n }, (_, i) => f(addDays(today, 1 - n + i)));
  function daily(series) {
    return (rows) => {
      const byDay = new Map(rows.map((r) => [r.day, r]));
      return days(31, (day) => ({
        day,
        ...Object.fromEntries(series.map((label, i) => [label, byDay.get(day)?.['v' + i] ?? 0])),
      }));
    };
  }
  query(
    '11459126',
    'SELECT day, count() v0, uniqExact(person) v1 FROM e30 WHERE organic GROUP BY day',
    daily(['Organic pageviews', 'Organic unique visitors']),
  );
  query(
    '11459127',
    `SELECT day, uniqExactIf(person,lang='en') v0, uniqExactIf(person,lang='es') v1,
    uniqExactIf(person,lang='ka') v2 FROM e30 WHERE organic GROUP BY day`,
    daily(['English organic visitors', 'Spanish organic visitors', 'Georgian organic visitors']),
  );

  function funnel(id, windowDays, steps) {
    // All steps here are disjoint. Refuse ambiguous simultaneous events
    // instead of silently choosing a different order than the SQL board.
    const conditions = steps.map(([, predicate]) => predicate);
    const names = steps.map(([name]) => name);
    query(
      id,
      `SELECT sum(ambiguous) AS ties, ${names.map((_, i) => `countIf(level >= ${i + 1}) AS v${i}`).join(',')}
      FROM (SELECT person, windowFunnel(${windowDays * 86400000000})(toUInt64(ts),${conditions.join(',')}) AS level,
        count() != uniqExact(ts) AS ambiguous FROM e30 WHERE ${conditions.map((p) => '(' + p + ')').join(' OR ')} GROUP BY person)`,
      ([r]) => {
        if (r.ties) throw Error('Ambiguous funnel order for ' + id);
        return names.map((step, i) => ({
          step,
          users: r['v' + i],
          conversion_pct: r.v0 ? Math.round((1000 * r['v' + i]) / r.v0) / 10 : null,
        }));
      },
    );
  }
  const signup = "kind='account_created' AND prod";
  const start = "kind='quiz_start' AND campaign";
  const match = "kind='match_started'";
  funnel('11459131', 7, [
    ['Google organic visit', 'organic'],
    ['Free SEO quiz started', start + ' AND regular'],
    ['Campaign signup CTA clicked', "kind='signup_click' AND site AND cta AND regular"],
    ['New account', signup],
  ]);
  funnel('11627699', 7, [
    ['Google organic visit', 'organic'],
    ['New account', signup],
    ['First observed match after signup', match],
  ]);
  funnel('10963142', 7, [
    ...['campaign_quiz_page_view', 'quiz_start', 'quiz_complete', 'signup_click'].map((k) => [
      k,
      `kind='${k}' AND campaign AND regular`,
    ]),
    ['auth_started', "kind='auth_started' AND site AND regular"],
    ['account_created', signup],
    ['onboarding_completed', "kind='onboarding_completed'"],
    ['match_started', match],
  ]);
  funnel('10962832', 1, [
    ['Hub viewed', "kind='campaign_quiz_hub_view' AND campaign"],
    ['Quiz card clicked', "kind='campaign_quiz_hub_click' AND campaign"],
  ]);
  funnel('10512460', 30, [
    ['Quiz viewed', "kind='campaign_quiz_page_view' AND campaign"],
    ['Quiz started', start],
    ['Quiz completed', "kind='quiz_complete' AND campaign"],
    ['Signup clicked', "kind='signup_click' AND campaign AND cta"],
  ]);

  function breakdown(id, filter, weekly = false) {
    const agg = weekly ? 'uniqExact(person)' : 'count()';
    const limit = weekly ? 20 : 25;
    query(
      id,
      `WITH x AS (SELECT ${weekly ? 'toMonday(day)' : 'day'} AS bucket,
      ifNull(${weekly ? 'domain' : 'slug'},'None') AS label, person FROM e${weekly ? 90 : 30} WHERE ${filter}),
      ranks AS (SELECT label, row_number() OVER (ORDER BY ${agg} DESC, label) AS rk FROM x GROUP BY label)
      SELECT bucket, if(rk <= ${limit}, x.label, 'Other') AS tag, least(rk,${limit + 1}) AS pos, ${agg} AS n
      FROM x INNER JOIN ranks USING (label) GROUP BY bucket, tag, pos ORDER BY pos`,
      (rows) => {
        if (!rows.length) return [];
        const labels = [...new Set(rows.map((r) => decode(r.tag)))];
        if (labels.some((l) => ['__proto__', 'constructor', 'prototype', 'day', 'week'].includes(l)))
          throw Error('Unsafe chart label');
        const byKey = new Map(rows.map((r) => [r.bucket + '|' + decode(r.tag), r.n]));
        const result = [];
        for (
          let d = weekly ? weekStart(addDays(today, -90)) : addDays(today, -30);
          d <= today;
          d = addDays(d, weekly ? 7 : 1)
        ) {
          result.push({
            [weekly ? 'week' : 'day']: d,
            ...Object.fromEntries(labels.map((l) => [l, byKey.get(d + '|' + l) ?? 0])),
          });
        }
        return result;
      },
    );
  }
  breakdown('10512461', "kind='campaign_quiz_page_view' AND campaign");
  breakdown('10512493', "kind='quiz_complete' AND campaign");
  breakdown('10962828', "kind='account_created' AND cta AND slug IS NOT NULL AND converted");
  breakdown('11456298', "kind='$pageview' AND site AND category IN ('ai_search','ai_assistant')", true);

  function top(id, range, label, filter, limit, agg, col, value, metric) {
    query(
      id,
      `WITH x AS (SELECT ${label} AS tag, person, ${metric ? 'toFloat64OrNull(' + metric + ')' : 'NULL'} AS v
         FROM e${range} WHERE ${filter}),
      ranks AS (SELECT tag, row_number() OVER (ORDER BY ${agg} DESC NULLS LAST, tag) AS rk FROM x GROUP BY tag)
      SELECT if(rk <= ${limit}, x.tag, 'Other') AS label, ${agg} AS val, count(v) AS samples FROM x
      INNER JOIN ranks USING(tag) GROUP BY label ORDER BY min(rk) > ${limit}, val DESC NULLS LAST, label`,
      (rows) =>
        rows.map((r) => ({ [col]: decode(r.label), [value]: r.val, ...(metric ? { samples: r.samples } : {}) })),
    );
  }
  top('11459130', 30, 'country', 'organic', 15, 'uniqExact(person)', 'country', 'organic_unique_visitors');
  top(
    '11459128',
    30,
    'assumeNotNull(route)',
    'organic AND route IS NOT NULL',
    20,
    'uniqExact(person)',
    'page',
    'organic_visitors',
  );
  top('11456300', 90, 'category', "kind='$pageview' AND site", 20, 'count()', 'traffic_category', 'pageviews');
  top(
    '11459136',
    7,
    "ifNull(endpoint,'None')",
    "kind='api_error' AND site AND regular AND server_error",
    10,
    'count()',
    'endpoint',
    'server_errors',
  );
  for (const [id, m] of [
    ['11459132', 'lcp'],
    ['11459134', 'inp'],
    ['11459135', 'cls'],
  ]) {
    const digits = m === 'cls' ? 3 : 0;
    top(
      id,
      14,
      'assumeNotNull(route)',
      `kind='$web_vitals' AND site AND regular AND route IS NOT NULL AND ${m} IS NOT NULL`,
      15,
      `round(toDecimal128(toString(quantileExactInclusiveOrNull(0.75)(v)), 12),${digits})`,
      'route',
      'p75_' + m + (digits ? '' : '_ms'),
      m,
    );
  }
  activityQueries({ end, micros, conversions, accounts, games, sessions, table, sql, query, daily, days, decode });
  query('td-total-users', 'SELECT total_users, day AS as_of FROM derby ORDER BY day DESC LIMIT 1');
  for (const [id, fields] of [
    ['td-new-users', 'new_users'],
    ['td-active', 'active_users AS dau, active_7d AS wau, active_30d AS mau'],
    ['td-matches', 'matches'],
  ]) {
    query(
      id,
      `SELECT d.day, ${fields} FROM (SELECT ${end}-toInt32(number) AS day FROM numbers(30)) d
      LEFT JOIN derby USING(day) ORDER BY d.day SETTINGS join_use_nulls=1`,
    );
  }
  query('td-daily-table', `SELECT * FROM derby WHERE day BETWEEN ${end}-13 AND ${end} ORDER BY day DESC`);

  sql.push("SELECT 'complete' AS marker FORMAT JSONEachRow;");
  const input = sql.join('\n');
  if (Buffer.byteLength(input) > 12 * 1024 * 1024) throw Error('Staging payload too large');
  const result = spawnSync(
    '/usr/bin/ssh',
    [
      '-oBatchMode=yes',
      '-oConnectTimeout=5',
      host,
      'docker exec -i qb-hq-pilot clickhouse-client --multiquery --max_threads=2 --max_execution_time=8 --max_memory_usage=600000000 --output_format_json_quote_64bit_integers=0',
    ],
    { input, encoding: 'utf8', timeout: 35000, maxBuffer: 2 * 1024 * 1024 },
  );
  if (result.status !== 0)
    throw Error('ClickHouse job failed ' + (result.stderr?.match(/Code: [0-9]+/)?.[0] ?? 'transport'));
  const grouped = Object.fromEntries(Object.keys(output).map((id) => [id, []]));
  const lines = result.stdout.trim().split('\n').filter(Boolean);
  if (JSON.parse(lines.pop()).marker !== 'complete') throw Error('ClickHouse result truncated');
  for (const line of lines) {
    const { tile_id, ...row } = JSON.parse(line);
    grouped[tile_id].push(row);
  }
  return Object.fromEntries(Object.entries(output).map(([id, format]) => [id, format(grouped[id])]));
}
