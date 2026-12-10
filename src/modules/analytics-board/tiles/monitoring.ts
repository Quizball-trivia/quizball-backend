import type { TileDef } from '../analytics-board.types.js';
import { addDays, georgiaToday } from '../analytics-board.days.js';
import { dayStart, realIdentity, signups } from '../analytics-board.sql.js';
import { dailyCompletions } from './matches.js';

/** PostHog dashboard "Monitoring & Alerts" (2034021): the alert charts the database can answer. */

const last31 = () => addDays(georgiaToday(), -30);

export const monitoringTiles: TileDef[] = [
  {
    id: '11349682', // MON: Matches started per day
    note: 'One start per real player in a match, like PostHog\'s match_started. Auction is recorded when it ends, so it lands on its finish day.',
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH m AS (
          SELECT (m.started_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, count(*) AS n
            FROM matches m
            JOIN match_players mp ON mp.match_id = m.id
            JOIN users u ON u.id = mp.user_id
           WHERE NOT m.is_dev AND m.started_at >= ${dayStart(tx, f)} AND m.started_at < ${dayStart(tx, t)} + interval '1 day'
             AND ${realIdentity(tx, 'u', ctx)}
           GROUP BY 1)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, coalesce(m.n, 0)::int AS match_started
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN m ON m.day = d::date
         ORDER BY d`;
    },
  },
  {
    id: '11349684', // MON: Accounts created per day
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH s AS (SELECT day, count(*) AS n FROM (${signups(tx, ctx, f, t)}) s GROUP BY day)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, coalesce(s.n, 0)::int AS account_created
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN s ON s.day = d::date
         ORDER BY d`;
    },
  },
  {
    id: '11349685', // MON: Daily challenges completed per day
    note: 'Includes guests\' completions.',
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH c AS (SELECT day, count(*) AS n FROM (${dailyCompletions(tx, ctx, f, t)}) c GROUP BY day)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, coalesce(c.n, 0)::int AS daily_challenge_completed
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN c ON c.day = d::date
         ORDER BY d`;
    },
  },
  {
    id: '12691818', // MON: Freecroco score deliveries that gave up, per hour
    note: 'Last 7 days by Georgia hour. Should always be 0.',
    async run(tx) {
      const f = addDays(georgiaToday(), -6);
      return tx`
        WITH h AS (
          SELECT date_trunc('hour', e.dead_at AT TIME ZONE 'Asia/Tbilisi') AS hour, count(*) AS n
            FROM partner_score_events e
           WHERE e.partner_slug = 'freecroco' AND e.environment = 'production' AND e.dead_at >= ${dayStart(tx, f)}
           GROUP BY 1)
        SELECT to_char(g, 'YYYY-MM-DD HH24:00') AS hour, coalesce(h.n, 0)::int AS partner_score_delivery_failed
          FROM generate_series(${f}::date::timestamp, date_trunc('hour', now() AT TIME ZONE 'Asia/Tbilisi'), interval '1 hour') g
          LEFT JOIN h ON h.hour = g
         ORDER BY g`;
    },
  },
];
