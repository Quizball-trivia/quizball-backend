import type { TileDef } from '../analytics-board.types.js';
import { addDays, georgiaToday } from '../analytics-board.days.js';
import { hasTableDerby, plays, tableDerbyDays } from '../analytics-board.sql.js';

/**
 * Dashboard "Table Derby" (new, not from PostHog). Reads partner_daily_stats: Table Derby's own daily counts, synced
 * every 30 minutes from its database, one row per Georgia day. A database the sync has not reached yet has no such
 * table, so every tile returns no rows there (the combined tile shows Quizball alone).
 */

const SYNCED = 'Counted in Table Derby\'s own database and synced every 30 minutes.';

const last30 = () => addDays(georgiaToday(), -29);

export const tableDerbyTiles: TileDef[] = [
  {
    id: 'td-total-users',
    note: SYNCED,
    async run(tx) {
      if (!(await hasTableDerby(tx))) return [];
      return tx`
        SELECT total_users, to_char(day, 'YYYY-MM-DD') AS as_of FROM partner_daily_stats
         WHERE partner = 'table-derby' ORDER BY day DESC LIMIT 1`;
    },
  },
  {
    id: 'td-new-users',
    note: SYNCED,
    async run(tx) {
      if (!(await hasTableDerby(tx))) return [];
      const t = georgiaToday();
      const f = last30();
      return tx`
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, coalesce(s.new_users, 0)::int AS new_users
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d
          LEFT JOIN partner_daily_stats s ON s.partner = 'table-derby' AND s.day = d::date
         ORDER BY d`;
    },
  },
  {
    id: 'td-active',
    note: `${SYNCED} WAU and MAU are the 7 and 30 days up to each day.`,
    async run(tx) {
      if (!(await hasTableDerby(tx))) return [];
      const t = georgiaToday();
      const f = last30();
      return tx`
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, s.active_users AS dau, s.active_7d AS wau, s.active_30d AS mau
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d
          LEFT JOIN partner_daily_stats s ON s.partner = 'table-derby' AND s.day = d::date
         ORDER BY d`;
    },
  },
  {
    id: 'td-matches',
    note: SYNCED,
    async run(tx) {
      if (!(await hasTableDerby(tx))) return [];
      const t = georgiaToday();
      const f = last30();
      return tx`
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, coalesce(s.matches, 0)::int AS matches
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d
          LEFT JOIN partner_daily_stats s ON s.partner = 'table-derby' AND s.day = d::date
         ORDER BY d`;
    },
  },
  {
    id: 'td-players-combined',
    note: 'Quizball players are counted like Daily active players (members, guests and Freecroco players). '
      + 'Table Derby players are added on top; they can\'t be matched to Quizball accounts.',
    from: last30,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last30();
      const tdOn = await hasTableDerby(tx);
      return tx`
        WITH a AS (SELECT day, count(DISTINCT person) AS n FROM (${plays(tx, ctx, f, t)}) x GROUP BY day),
             td AS (${tableDerbyDays(tx, tdOn, f, t)})
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               coalesce(a.n, 0)::int AS quizball,
               coalesce(td.active_users, 0)::int AS table_derby,
               (coalesce(a.n, 0) + coalesce(td.active_users, 0))::int AS total
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d
          LEFT JOIN a ON a.day = d::date LEFT JOIN td ON td.day = d::date
         ORDER BY d`;
    },
  },
  {
    id: 'td-daily-table',
    note: `${SYNCED} Synced at is Georgia time.`,
    async run(tx) {
      if (!(await hasTableDerby(tx))) return [];
      return tx`
        SELECT to_char(day, 'YYYY-MM-DD') AS day, total_users, new_users, active_users, active_7d, active_30d, matches,
               to_char(updated_at AT TIME ZONE 'Asia/Tbilisi', 'YYYY-MM-DD HH24:MI') AS synced_at
          FROM partner_daily_stats
         WHERE partner = 'table-derby' AND day BETWEEN ${addDays(georgiaToday(), -13)}::date AND ${georgiaToday()}::date
         ORDER BY day DESC`;
    },
  },
];
