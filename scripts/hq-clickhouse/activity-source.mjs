import { realIdentity } from '../../src/modules/analytics-board/analytics-board.sql.ts';
import { addDays } from '../../src/modules/analytics-board/analytics-board.days.ts';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const limit = 10000;

// Project only the accounts referenced by recent events. Resolve case-insensitive
// UUIDs for exclusions, but retain the exact distinct ID for grouping.
export async function activitySource(tx, ctx, today, events, keys, ordinal) {
  const sessions = await tx`
    SELECT (extract(epoch FROM ts)*1000000)::bigint::text AS ts, session_id, distinct_id
    FROM analytics.events WHERE source='web' AND session_id IS NOT NULL
      AND ts >= (${addDays(today, -31)}::date::timestamp AT TIME ZONE 'Asia/Tbilisi')
      AND ts < (${addDays(today, 1)}::date::timestamp AT TIME ZONE 'Asia/Tbilisi')
    LIMIT ${limit + 1}`;
  if (sessions.length > limit) throw Error('Staging session budget exceeded');
  for (const e of events) {
    e.owner = uuid.test(e.browser) ? ordinal(e.browser.toLowerCase()) : 0;
    e.browser = ordinal(e.browser);
    e.account = ordinal(e.account);
    e.anon = ordinal(e.anon);
  }
  const ids = [...keys.keys()].filter((s) => uuid.test(s) && s === s.toLowerCase());
  const accounts = ids.length
    ? await tx`
    SELECT u.id, (${realIdentity(tx, 'u', ctx)}) IS NOT TRUE AS excluded,
      (NOT is_ai AND NOT is_seed) IS NOT TRUE AS bot,
      CASE WHEN NOT is_guest AND onboarding_complete THEN
        (extract(epoch FROM created_at)*1000000)::bigint::text END AS joined
    FROM users u WHERE u.id = ANY(${ids}::uuid[])`
    : [];
  // Only read games for possible matchmaking or onboarding accounts.
  const taps = events.filter((e) => ['auth_started', 'matchmaking_started'].includes(e.kind));
  const browsers = new Set(taps.map((e) => e.browser));
  const possible = new Set([
    ...taps.map((e) => e.account),
    ...events.filter((e) => e.kind === '$identify' && browsers.has(e.anon)).map((e) => e.account),
  ]);
  const candidates = accounts.filter((r) => !r.excluded && possible.has(ordinal(r.id))).map((r) => r.id);
  const games = candidates.length
    ? await tx`
    SELECT mp.user_id, (extract(epoch FROM m.started_at)*1000000)::bigint::text AS started,
      CASE WHEN m.status='completed' THEN (extract(epoch FROM m.ended_at)*1000000)::bigint::text END AS ended
    FROM match_players mp JOIN matches m ON mp.match_id=m.id
    WHERE mp.user_id=ANY(${candidates}::uuid[]) AND NOT m.is_dev
      AND m.started_at >= (${addDays(today, -32)}::date::timestamp AT TIME ZONE 'Asia/Tbilisi')
      LIMIT ${limit + 1}`
    : [];
  if (games.length > limit) throw Error('Staging match budget exceeded');
  const sessionKeys = new Map();
  return {
    blocked: accounts.filter((r) => r.excluded).map((r) => ({ account: ordinal(r.id) })),
    accounts: accounts.map((r) => ({ account: ordinal(r.id), bot: r.bot, joined: r.joined ?? '0' })),
    games: games.map((r) => ({ account: ordinal(r.user_id), started: r.started, ended: r.ended ?? '0' })),
    sessions: sessions.map((r) => {
      if (!sessionKeys.has(r.session_id)) sessionKeys.set(r.session_id, sessionKeys.size + 1);
      return { session: sessionKeys.get(r.session_id), browser: ordinal(r.distinct_id), ts: r.ts };
    }),
  };
}
