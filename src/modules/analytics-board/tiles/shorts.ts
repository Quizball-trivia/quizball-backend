import type { TileDef } from '../analytics-board.types.js';
import { addDays, georgiaToday } from '../analytics-board.days.js';
import { anonIdExpr, dayStart, realIdentity } from '../analytics-board.sql.js';

/** What a browser sends when a game starts, with or without an account. */
const PLAY = ['match_started', 'game_start', 'quiz_start', 'daily_challenge_started'];

/**
 * HQ → Marketing → Shorts: who came through the links on our social accounts and under our Shorts (utm_medium=shorts,
 * made by ops/shorts/social.py in quizball-question-agents), and what they did then. A person belongs to the link they
 * opened first in these 30 days.
 */
export const shortsTiles: TileDef[] = [
  {
    id: 'shorts-visits',
    note: 'Last 30 days = today and the 29 Georgia days before it. A browser counts once.',
    async run(tx, ctx) {
      const [has] = await tx<{ ok: boolean }[]>`SELECT to_regclass('analytics.events') IS NOT NULL AS ok`;
      if (!has?.ok) return [];
      const today = georgiaToday();
      const since = dayStart(tx, addDays(today, -29));
      const anon = anonIdExpr(tx, 'i', ctx);
      return tx`
        WITH v AS (
          SELECT DISTINCT ON (e.distinct_id) e.distinct_id AS browser, e.user_id, e.ts, lower(e.props->>'utm_source') AS network,
                 lower(coalesce(e.props->>'utm_campaign', '')) AS link
            FROM analytics.events e
           WHERE e.event = '$pageview' AND e.props->>'utm_medium' = 'shorts' AND e.ts >= ${since}
             AND analytics.seo_traffic_category_v1((e.props->>'$raw_user_agent') COLLATE "C") = 'regular'
           ORDER BY e.distinct_id, e.ts),
        -- Read once for all visitors: no index finds the sign-in of one browser.
        ids AS MATERIALIZED (
          SELECT ${anon} AS browser, i.user_id, i.ts FROM analytics.events i
           WHERE i.event = '$identify' AND i.ts >= ${since} - interval '1 day' AND i.user_id IS NOT NULL AND ${anon} IS NOT NULL),
        who AS (
          -- Who was signed in already never identifies again: the visit itself says who it is.
          SELECT DISTINCT ON (v.browser) v.browser, v.ts, v.network, v.link, coalesce(ids.user_id, v.user_id) AS account
            FROM v LEFT JOIN ids ON ids.browser = v.browser AND ids.ts >= v.ts - interval '1 day'
           ORDER BY v.browser, ids.ts),
        what AS (
          SELECT DISTINCT ON (coalesce(w.account::text, w.browser)) w.network, w.link, coalesce(w.account::text, w.browser) AS person,
                 EXISTS (SELECT 1 FROM analytics.events p
                          WHERE p.distinct_id IN (w.browser, w.account::text) AND p.ts >= w.ts AND p.event IN ${tx(PLAY)}) AS played,
                 -- An account from before the visit is an old player coming back. Browser clocks get ten minutes.
                 u.id IS NOT NULL AND NOT u.is_guest AND u.created_at >= w.ts - interval '10 minutes' AS joined
            FROM who w LEFT JOIN users u ON u.id = w.account
           WHERE w.network IN ('youtube', 'instagram', 'facebook', 'tiktok') AND (u.id IS NULL OR (${realIdentity(tx, 'u', ctx)}))
           ORDER BY coalesce(w.account::text, w.browser), w.ts)
        SELECT network, link, count(DISTINCT person)::int AS visitors, count(DISTINCT person) FILTER (WHERE played)::int AS players,
               count(DISTINCT person) FILTER (WHERE joined)::int AS accounts
          FROM what GROUP BY 1, 2 ORDER BY 3 DESC, 1, 2 LIMIT 200`;
    },
  },
];
