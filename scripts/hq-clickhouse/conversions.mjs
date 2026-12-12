import { addDays } from '../../src/modules/analytics-board/analytics-board.days.ts';
import { realIdentity } from '../../src/modules/analytics-board/analytics-board.sql.ts';

// Derive channel locally, before the per-run tokenization of labels.
export function channel(utm, ref) {
  if (['ig', 'instagram'].includes(utm)) return 'instagram';
  if (['fb', 'facebook'].includes(utm)) return 'facebook';
  if (/^[a-z0-9_.-]{1,40}$/.test(utm)) return utm;
  if (utm) return 'other campaign';
  if (/(^|\.)(facebook\.com|fb\.com|fb\.me)$/.test(ref)) return 'facebook';
  if (/(^|\.)instagram\.com$/.test(ref)) return 'instagram';
  if (/(^|\.)(youtube\.com|youtu\.be)$/.test(ref)) return 'youtube';
  if (/(^|\.)tiktok\.com$/.test(ref)) return 'tiktok';
  if (/(^|\.)google(\.[a-z]{2,3}){1,2}$/.test(ref) && !ref.startsWith('accounts.')) return 'google organic';
  if (/(^|\.)(bing\.com|duckduckgo\.com|yahoo(\.[a-z]{2,3}){1,2})$/.test(ref)) return 'other search';
  return !ref || ref === '$direct' ? 'direct' : 'other referral';
}

export async function conversionSource(tx, ctx, today, ordinal) {
  const start = addDays(today, -30) + 'T00:00:00+04:00';
  const stop = addDays(today, 1) + 'T00:00:00+04:00';
  const users = await tx`SELECT id FROM users u WHERE NOT is_guest AND onboarding_complete
    AND u.created_at>=${start} AND u.created_at<${stop} AND ${realIdentity(tx, 'u', ctx)} LIMIT 10001`;
  const purchases = await tx`SELECT to_char(p.created_at AT TIME ZONE 'Asia/Tbilisi','YYYY-MM-DD') AS day
    FROM store_purchases p JOIN users u ON u.id=p.user_id WHERE p.status='completed' AND p.currency='coins'
    AND p.created_at>=${start} AND p.created_at<${stop} AND ${realIdentity(tx, 'u', ctx)} LIMIT 10001`;
  const friends = await tx`SELECT lm.user_id,(extract(epoch FROM lm.joined_at)*1000000)::bigint::text AS ts
    FROM lobby_members lm JOIN lobbies l ON l.id=lm.lobby_id
    WHERE lm.joined_at>=${start} AND l.mode='friendly' AND l.host_user_id<>lm.user_id LIMIT 10001`;
  if (Math.max(users.length, purchases.length, friends.length) > 10000)
    throw Error('Staging conversion budget exceeded');
  return {
    signups: users.map((u) => ({ account: ordinal(u.id) })),
    purchases,
    friends: friends.map((r) => ({ account: ordinal(r.user_id), ts: r.ts })),
  };
}

export function conversionQueries({ end, conversions, table, query, stages, daily, decode }) {
  table('signups', 'account UInt32', conversions.signups);
  table('purchases', 'day Date', conversions.purchases);
  table('friends', 'account UInt32,ts Int64', conversions.friends);
  query(
    '8967888',
    `SELECT day,countIf(sale) AS v0,countIf(NOT sale) AS v1 FROM (
    SELECT day,true AS sale FROM purchases UNION ALL SELECT day,false AS sale FROM activity30 WHERE eligible AND kind='purchase_cancelled'
    ) GROUP BY day`,
    daily(['purchased', 'cancelled']),
  );
  query(
    '9131495',
    `WITH first_taps AS (SELECT person,argMin(tuple(method,uid),ts) AS tap,min(ts) AS tapped FROM activity30
    WHERE eligible AND kind='auth_started' AND method!='' GROUP BY person)
    SELECT tap.1 AS method,count() AS auth_intent_users,
      countIf(joined>=tapped-600000000 AND toDate(fromUnixTimestamp64Micro(joined,'Asia/Tbilisi')) BETWEEN ${end}-30 AND ${end}) AS real_signups
      FROM first_taps LEFT JOIN accounts ON account=tap.2 GROUP BY method ORDER BY auth_intent_users DESC,method`,
    (rows) => rows.map((r) => ({ ...r, success_pct: Math.round((1000 * r.real_signups) / r.auth_intent_users) / 10 })),
  );
  query(
    '8967870',
    `WITH scoped AS (SELECT * FROM events WHERE toDate(fromUnixTimestamp64Micro(ts,'Asia/Tbilisi')) BETWEEN ${end}-30 AND ${end}),
    ids AS (SELECT account,account AS did FROM signups UNION DISTINCT
       SELECT argMin(account,ts) AS linked, anon AS did FROM scoped WHERE kind='$identify' AND anon!=0 AND account!=0 GROUP BY anon),
    touches AS (SELECT i.account AS member,argMin(e.channel,e.ts) AS tag FROM ids i
        INNER JOIN scoped e ON e.browser=i.did WHERE e.kind='$pageview' GROUP BY i.account)
    SELECT tag,count() AS signups FROM signups LEFT JOIN touches ON account=member GROUP BY tag`,
    (rows) =>
      rows
        .map((r) => ({ channel: decode(r.tag) || 'not tracked', signups: r.signups }))
        .sort((a, b) => b.signups - a.signups || Buffer.compare(Buffer.from(a.channel), Buffer.from(b.channel))),
  );
  query(
    '8967871',
    `WITH sent AS (SELECT person,uid,ts FROM activity30 WHERE kind='friend_lobby_invite_sent' AND eligible),
    hits AS (SELECT s.person AS who FROM sent s INNER JOIN friends f ON s.uid=f.account WHERE f.ts BETWEEN s.ts AND s.ts+604800000000
      UNION ALL SELECT s.person AS who FROM sent s INNER JOIN activity30 a ON s.person=a.person
       WHERE a.kind='friend_lobby_invite_accepted' AND a.eligible AND a.ts BETWEEN s.ts AND s.ts+604800000000)
    SELECT (SELECT uniqExact(person) FROM sent) AS s0,uniqExact(who) AS s1 FROM hits`,
    stages(['Invite sent', 'Invite accepted']),
  );
  query(
    '8967867',
    `WITH searches AS (SELECT person,uid,ts FROM activity30 WHERE kind='matchmaking_started' AND eligible),
    found AS (SELECT DISTINCT s.person AS who,s.uid AS player,s.ts AS began FROM searches s INNER JOIN activity30 h ON h.person=s.person
      WHERE h.eligible AND h.kind='matchmaking_human_found' AND h.ts BETWEEN s.ts AND s.ts+3600000000)
    SELECT (SELECT uniqExact(person) FROM searches) AS s0,(SELECT uniqExact(who) FROM found) AS s1,
      uniqExact(who) AS s2,uniqExactIf(who,ended>0 AND ended<=began+3600000000) AS s3
      FROM found INNER JOIN games ON player=account WHERE started BETWEEN began-300000000 AND began+3600000000`,
    stages(['Matchmaking started', 'Opponent found', 'Match started', 'Match completed']),
  );
}
