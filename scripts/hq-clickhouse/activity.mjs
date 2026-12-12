import { conversionQueries } from './conversions.mjs';
// The activity dashboards use different identity rules from SEO. A direct
// account can exclude a bot, while distinct users are still grouped by the
// linked account or the original distinct ID. Each window has its own links.
export function activityQueries({
  end,
  micros,
  conversions,
  accounts,
  games,
  sessions,
  table,
  sql,
  query,
  daily,
  days,
  decode,
}) {
  if (!/^\d{16}$/.test(micros)) throw Error('Invalid snapshot clock');
  table('accounts', 'account UInt32, bot Bool, joined Int64', accounts);
  table('games', 'account UInt32, started Int64, ended Int64', games);
  table('sessions', 'session UInt32, browser UInt32, ts Int64', sessions);
  const dayUs = 86400000000;
  for (const n of [6, 30, 31]) {
    sql.push(`CREATE TEMPORARY TABLE activity${n} AS
      WITH scoped AS (SELECT *, toDate(fromUnixTimestamp64Micro(ts,'Asia/Tbilisi')) AS day
        FROM events WHERE day BETWEEN ${end}-${n} AND ${end}),
      links AS (SELECT anon,argMin(account,ts) AS linked FROM scoped
        WHERE kind='$identify' AND account!=0 AND anon!=0 GROUP BY anon)
      SELECT e.*, if(linked != 0,linked,browser) AS person, if(linked != 0,linked,account) AS uid,
        if(uid != 0,uid,owner) AS identity_key, identity_key NOT IN (SELECT account FROM blocked) AS eligible
      FROM scoped e LEFT JOIN links l ON l.anon=e.browser
      WHERE kind!='$identify' AND identity_key NOT IN (SELECT account FROM accounts WHERE bot);`);
  }
  function stages(names) {
    return ([r]) =>
      names.map((step, i) => ({
        step,
        users: r['s' + i],
        conversion_pct: r.s0 ? Math.round((1000 * r['s' + i]) / r.s0) / 10 : 0,
      }));
  }
  conversionQueries({ end, conversions, table, query, stages, daily, decode });
  query(
    '8967851',
    `WITH auth AS (SELECT person, uid, ts FROM activity30 WHERE kind='auth_started' AND eligible),
    onboarded AS (SELECT a.person,a.uid,a.ts,u.joined FROM auth a INNER JOIN accounts u ON u.account=a.uid
      WHERE u.joined BETWEEN a.ts-600000000 AND a.ts+14*${dayUs})
    SELECT (SELECT uniqExact(person) FROM auth) AS s0, (SELECT uniqExact(person) FROM onboarded) AS s1,
      uniqExact(a.person) AS s2 FROM onboarded a INNER JOIN games g ON g.account=a.uid
      WHERE g.started>=a.joined-${dayUs} AND g.ended BETWEEN a.joined AND a.ts+14*${dayUs}`,
    stages(['Auth started (tapped button)', 'Onboarding completed (real new user)', 'First match completed']),
  );
  query(
    '9131502',
    `WITH starters AS (
      SELECT person,min(ts) AS first_ts,argMin(tuple(agent),ts).1 AS first_browser
      FROM activity31 WHERE kind='auth_started' AND ts >= ${micros}-30*${dayUs} GROUP BY person)
    SELECT first_browser, count() AS started_auth,
      countIf(joined >= ${micros}-30*${dayUs} AND joined >= first_ts-600000000) AS reached_onboarding
      FROM starters LEFT JOIN accounts ON account=person GROUP BY first_browser HAVING started_auth>=5`,
    (rows) =>
      rows
        .map((r) => ({
          browser: decode(r.first_browser) ?? 'Unknown',
          started_auth: r.started_auth,
          reached_onboarding: r.reached_onboarding,
          success_pct: Math.round((1000 * r.reached_onboarding) / r.started_auth) / 10,
        }))
        .sort(
          (a, b) => b.started_auth - a.started_auth || Buffer.compare(Buffer.from(a.browser), Buffer.from(b.browser)),
        ),
  );
  // Rows with equal timestamps are peers in the original RANGE frame.
  query(
    '8967877',
    `SELECT countIf(level>=1) AS s0,countIf(level>=2) AS s1,countIf(level=3) AS s2
    FROM (SELECT person,windowFunnel(${dayUs})(toUInt64(ts),kind='store_viewed',kind='purchase_modal_opened',kind='item_purchased') AS level
      FROM activity30 WHERE eligible AND kind IN ('store_viewed','purchase_modal_opened','item_purchased') GROUP BY person)`,
    stages(['Store viewed', 'Purchase modal opened', 'Item purchased']),
  );
  for (const [id, kind] of [
    ['8967889', 'api_error'],
    ['8967894', 'socket_reconnected'],
  ]) {
    query(id, `SELECT day,count() AS v0 FROM activity30 WHERE eligible AND kind='${kind}' GROUP BY day`, daily([kind]));
  }
  query(
    '8967892',
    `SELECT endpoint,count() AS n FROM activity30 WHERE eligible AND kind='api_error' GROUP BY endpoint`,
    (rows) => {
      const counts = new Map();
      for (const r of rows) {
        const name = decode(r.endpoint) ?? 'unknown';
        counts.set(name, (counts.get(name) ?? 0) + r.n);
      }
      const ranked = [...counts].sort(([a, n], [b, m]) => m - n || Buffer.compare(Buffer.from(a), Buffer.from(b)));
      const totals = new Map();
      ranked.forEach(([name, n], i) => {
        const label = i < 15 ? name : 'Other';
        totals.set(label, (totals.get(label) ?? 0) + n);
      });
      return [...totals].map(([endpoint, api_error]) => ({ endpoint, api_error }));
    },
  );
  query(
    '11414954',
    `SELECT day,uniqExact(person) AS v0 FROM activity30
    WHERE kind='ranked_queue_join_ignored' AND existing GROUP BY day`,
    daily(['ranked_queue_join_ignored']),
  );
  query(
    '11349681',
    `WITH hourly AS (SELECT intDiv(ts,3600000000) AS h,uniqExact(person) AS n
    FROM activity6 WHERE kind='mobile_verification_failed' GROUP BY h)
    SELECT formatDateTime(toDateTime(grid.h*3600,'Asia/Tbilisi'),'%F %H:00') AS hour,n AS mobile_verification_failed
    FROM (SELECT intDiv(${micros},3600000000)-number AS h FROM numbers(168)) grid
    LEFT JOIN hourly USING(h) WHERE toDate(toDateTime(grid.h*3600,'Asia/Tbilisi')) >= ${end}-6 ORDER BY grid.h`,
  );
  query(
    '12692223',
    `SELECT day,refusal,count() AS n FROM activity30 WHERE refusal IS NOT NULL GROUP BY day,refusal`,
    (rows) => {
      const totals = new Map();
      const values = new Map();
      for (const r of rows) {
        const key = decode(r.refusal);
        if (['day', '__proto__', 'constructor', 'prototype'].includes(key)) throw Error('Unsafe chart label');
        totals.set(key, (totals.get(key) ?? 0) + r.n);
        values.set(r.day + '|' + key, r.n);
      }
      const keys = [...totals.keys()].sort((a, b) => totals.get(b) - totals.get(a) || a.localeCompare(b));
      if (!keys.length) keys.push('Requests');
      return days(31, (day) => ({ day, ...Object.fromEntries(keys.map((k) => [k, values.get(day + '|' + k) ?? 0])) }));
    },
  );
  query(
    '12287525',
    `WITH spans AS (SELECT session,min(ts) AS t0,max(ts) AS t1,argMax(browser,ts) AS last_id
      FROM sessions GROUP BY session HAVING toDate(fromUnixTimestamp64Micro(t0,'Asia/Tbilisi'))>=${end}-30),
    people AS (SELECT toDate(fromUnixTimestamp64Micro(t0,'Asia/Tbilisi')) AS d,last_id,
        sum(least(t1-t0,7200000000))/60000000 AS minutes FROM spans GROUP BY d,last_id)
    SELECT d,count() AS users,round(toDecimal128(toString(quantileExactInclusive(0.5)(minutes)),10),1) AS median_min,
      round(toDecimal128(toString(avg(minutes)),10),1) AS avg_min,
      round(toDecimal128(toString(quantileExactInclusive(0.9)(minutes)),10),0) AS p90_min
      FROM people GROUP BY d ORDER BY d`,
  );
}
