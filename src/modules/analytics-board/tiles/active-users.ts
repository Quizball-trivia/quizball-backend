import type { TileDef } from '../analytics-board.types.js';
import { addDays, georgiaToday, weekStart } from '../analytics-board.days.js';
import {
  hasTableDerby, partnerNewPlayers, partnerPlayersTotal, plays, registeredTotal, signups, tableDerbyDays,
  tableDerbyTotal, unlinkedPlayedGuests,
} from '../analytics-board.sql.js';

/**
 * PostHog dashboard "Active Users" (1711580). Tile ids are the PostHog insight ids; column names match the saved
 * PostHog queries so the CMS can reuse their chart settings. Players = people who started any game.
 * PostHog's rolling windows (last 7/30 days from now) become whole Georgia days here: "last 7 days" is today and
 * the 6 days before it; the 30-day charts show today and the 30 days before it (31 bars, like PostHog's).
 */

const ACCESS_LABEL = `CASE access WHEN 3 THEN 'Freecroco' WHEN 2 THEN 'Member' ELSE 'Guest' END`;
const SEVEN_DAYS = 'Last 7 days = today and the 6 Georgia days before it.';
const TD = 'Includes Table Derby players (counted in its own database, synced every 30 minutes).';

const last7 = () => addDays(georgiaToday(), -6);
const last31 = () => addDays(georgiaToday(), -30);
const weeks14 = () => addDays(weekStart(georgiaToday()), -7 * 13);
const sinceMay = () => '2026-05-01';

export const activeUsersTiles: TileDef[] = [
  {
    id: '12142642', // Active players — DAU / WAU / MAU
    note: `${SEVEN_DAYS} Last 30 days = today and the 29 Georgia days before it. ${TD}`,
    from: () => addDays(georgiaToday(), -29),
    async run(tx, ctx) {
      const t = georgiaToday();
      const w = addDays(t, -6);
      const m = addDays(t, -29);
      const tdOn = await hasTableDerby(tx);
      // Each period takes the person's access inside that period only.
      return tx`
        WITH x AS (${plays(tx, ctx, m, t)}),
        td AS (${tableDerbyDays(tx, tdOn, t, t)}),
        per AS (
          SELECT '1 · Today (DAU)' AS period, person, max(access) AS access FROM x WHERE day = ${t}::date GROUP BY person
          UNION ALL SELECT '2 · Last 7 days (WAU)', person, max(access) FROM x WHERE day >= ${w}::date GROUP BY person
          UNION ALL SELECT '3 · Last 30 days (MAU)', person, max(access) FROM x WHERE day >= ${m}::date GROUP BY person
        )
        SELECT p.period,
               (count(per.person) + coalesce(max(tdp.n), 0))::int AS including_guests,
               count(per.person) FILTER (WHERE per.access = 2)::int AS members_only,
               count(per.person) FILTER (WHERE per.access = 3)::int AS freecroco,
               coalesce(max(tdp.n), 0)::int AS table_derby
          FROM (VALUES ('1 · Today (DAU)'), ('2 · Last 7 days (WAU)'), ('3 · Last 30 days (MAU)')) p(period)
          LEFT JOIN per ON per.period = p.period
          LEFT JOIN (SELECT '1 · Today (DAU)' AS period, active_users AS n FROM td
                     UNION ALL SELECT '2 · Last 7 days (WAU)', active_7d FROM td
                     UNION ALL SELECT '3 · Last 30 days (MAU)', active_30d FROM td) tdp ON tdp.period = p.period
         GROUP BY p.period ORDER BY p.period`;
    },
  },
  {
    id: '11916540', // Total registered users (all platforms combined)
    note: `All platforms combined: Quizball registered accounts + Freecroco production players + Table Derby players.`,
    async run(tx) {
      const tdOn = await hasTableDerby(tx);
      return tx`
        SELECT ((${registeredTotal(tx)}) + (${partnerPlayersTotal(tx)}) + (${tableDerbyTotal(tx, tdOn)}))::int AS registered_members`;
    },
  },
  {
    id: '9305438', // Players today — including guests
    note: TD,
    from: () => georgiaToday(),
    async run(tx, ctx) {
      const t = georgiaToday();
      const tdOn = await hasTableDerby(tx);
      return tx`
        SELECT ((SELECT count(DISTINCT person) FROM (${plays(tx, ctx, t, t)}) x)
              + coalesce((SELECT sum(active_users) FROM (${tableDerbyDays(tx, tdOn, t, t)}) td), 0))::int AS players_today`;
    },
  },
  {
    id: '9305431', // New users per day — Quizball + Freecroco = total
    note: TD,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      const tdOn = await hasTableDerby(tx);
      return tx`
        WITH q AS (SELECT day, count(*)::int AS n FROM (${signups(tx, ctx, f, t)}) s GROUP BY day),
             fc AS (SELECT day, count(*)::int AS n FROM (${partnerNewPlayers(tx, f, t)}) s GROUP BY day),
             td AS (${tableDerbyDays(tx, tdOn, f, t)})
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               (coalesce(q.n, 0) + coalesce(fc.n, 0) + coalesce(td.new_users, 0))::int AS new_accounts,
               coalesce(q.n, 0)::int AS quizball_signups, coalesce(fc.n, 0)::int AS freecroco,
               coalesce(td.new_users, 0)::int AS table_derby
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d
          LEFT JOIN q ON q.day = d::date LEFT JOIN fc ON fc.day = d::date LEFT JOIN td ON td.day = d::date
         ORDER BY d`;
    },
  },
  {
    id: '9305410', // Daily active players — stacked by access/platform + total line
    note: TD,
    from: last31,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      const tdOn = await hasTableDerby(tx);
      return tx`
        WITH a AS (SELECT day, person, max(access) AS access FROM (${plays(tx, ctx, f, t)}) x GROUP BY day, person),
             td AS (${tableDerbyDays(tx, tdOn, f, t)})
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               (count(a.person) + coalesce(max(td.active_users), 0))::int AS including_guests,
               count(a.person) FILTER (WHERE a.access = 2)::int AS members_only,
               count(a.person) FILTER (WHERE a.access = 1)::int AS guests_only,
               count(a.person) FILTER (WHERE a.access = 3)::int AS freecroco,
               coalesce(max(td.active_users), 0)::int AS table_derby
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d
          LEFT JOIN a ON a.day = d::date LEFT JOIN td ON td.day = d::date
         GROUP BY d ORDER BY d`;
    },
  },
  {
    id: '9305439', // Players (last 7 days) — including guests
    note: `${SEVEN_DAYS} ${TD}`,
    from: last7,
    async run(tx, ctx) {
      const t = georgiaToday();
      const tdOn = await hasTableDerby(tx);
      return tx`
        SELECT ((SELECT count(DISTINCT person) FROM (${plays(tx, ctx, last7(), t)}) x)
              + coalesce((SELECT sum(active_7d) FROM (${tableDerbyDays(tx, tdOn, t, t)}) td), 0))::int AS players_7d`;
    },
  },
  {
    id: '12142671', // Weekly active players (Monday weeks, this week + 13 before)
    from: weeks14,
    async run(tx, ctx) {
      return tx`
        WITH a AS (SELECT date_trunc('week', day)::date AS week_start, person, max(access) AS access
                     FROM (${plays(tx, ctx, weeks14(), georgiaToday())}) x GROUP BY 1, person)
        SELECT to_char(week_start, 'YYYY-MM-DD') AS week_start,
               count(*)::int AS including_guests,
               count(*) FILTER (WHERE access = 2)::int AS members_only,
               count(*) FILTER (WHERE access = 3)::int AS freecroco
          FROM a GROUP BY week_start ORDER BY week_start`;
    },
  },
  {
    id: '12056494', // Daily players — guests, members (and Freecroco)
    note: 'No "Unknown" group: the database knows whether every player was a guest, member or Freecroco player.',
    from: last31,
    async run(tx, ctx) {
      return tx`
        WITH a AS (SELECT day, person, max(access) AS access FROM (${plays(tx, ctx, last31(), georgiaToday())}) x GROUP BY day, person)
        SELECT to_char(day, 'YYYY-MM-DD') AS day, ${tx.unsafe(ACCESS_LABEL)} AS access, count(*)::int AS players
          FROM a GROUP BY day, access ORDER BY day, access`;
    },
  },
  {
    id: '12056496', // Players by game — last 7 days
    note: SEVEN_DAYS,
    from: last7,
    async run(tx, ctx) {
      return tx`
        WITH a AS (SELECT CASE WHEN mode LIKE 'freecroco:%' THEN mode ELSE regexp_replace(mode, '^(room|duel):', '') END AS game,
                          person, max(access) AS access
                     FROM (${plays(tx, ctx, last7(), georgiaToday())}) x GROUP BY 1, person)
        SELECT game, count(*)::int AS players,
               count(*) FILTER (WHERE access = 2)::int AS members,
               count(*) FILTER (WHERE access = 1)::int AS guests,
               count(*) FILTER (WHERE access = 3)::int AS freecroco
          FROM a GROUP BY game ORDER BY players DESC, game`;
    },
  },
  {
    id: '12056495', // Players by access — last 7 days
    note: SEVEN_DAYS,
    from: last7,
    async run(tx, ctx) {
      return tx`
        WITH a AS (SELECT person, max(access) AS access FROM (${plays(tx, ctx, last7(), georgiaToday())}) x GROUP BY person)
        SELECT ${tx.unsafe(ACCESS_LABEL)} AS access, count(*)::int AS players FROM a GROUP BY 1 ORDER BY players DESC`;
    },
  },
  {
    id: '9305411', // Daily active members (members + Freecroco)
    note: 'Counts members who started a game. Page/app visits without a game join when web tracking is live.',
    from: last31,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH a AS (SELECT day, person, max(access) AS access FROM (${plays(tx, ctx, f, t)}) x GROUP BY day, person)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               count(a.person) FILTER (WHERE a.access >= 2)::int AS active_users,
               count(a.person) FILTER (WHERE a.access = 3)::int AS freecroco
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN a ON a.day = d::date
         GROUP BY d ORDER BY d`;
    },
  },
  {
    id: '10167161', // Monthly active players since May 2026
    from: sinceMay,
    async run(tx, ctx) {
      return tx`
        WITH a AS (SELECT date_trunc('month', day)::date AS month, person, max(access) AS access
                     FROM (${plays(tx, ctx, sinceMay(), georgiaToday())}) x GROUP BY 1, person)
        SELECT to_char(month, 'YYYY-MM-DD') AS month,
               count(*)::int AS including_guests,
               count(*) FILTER (WHERE access = 2)::int AS members_only,
               count(*) FILTER (WHERE access = 3)::int AS freecroco
          FROM a GROUP BY month ORDER BY month`;
    },
  },
  {
    id: '12293251', // Total users — registered + guests who played + Freecroco + Table Derby
    note: TD,
    async run(tx) {
      const tdOn = await hasTableDerby(tx);
      return tx`
        SELECT ((${registeredTotal(tx)}) + (${unlinkedPlayedGuests(tx)}) + (${partnerPlayersTotal(tx)})
              + (${tableDerbyTotal(tx, tdOn)}))::int AS total_users`;
    },
  },
  {
    id: '14026119', // New users today & yesterday
    note: TD,
    async run(tx, ctx) {
      const t = georgiaToday();
      const y = addDays(t, -1);
      const tdOn = await hasTableDerby(tx);
      return tx`
        WITH q AS (SELECT day, count(*)::int AS n FROM (${signups(tx, ctx, y, t)}) s GROUP BY day),
             fc AS (SELECT day, count(*)::int AS n FROM (${partnerNewPlayers(tx, y, t)}) s GROUP BY day),
             td AS (${tableDerbyDays(tx, tdOn, y, t)})
        SELECT CASE WHEN d::date = ${t}::date THEN 'Today' ELSE 'Yesterday' END AS period,
               coalesce(q.n, 0)::int AS quizball, coalesce(fc.n, 0)::int AS freecroco,
               coalesce(td.new_users, 0)::int AS table_derby,
               (coalesce(q.n, 0) + coalesce(fc.n, 0) + coalesce(td.new_users, 0))::int AS total
          FROM generate_series(${y}::date, ${t}::date, interval '1 day') d
          LEFT JOIN q ON q.day = d::date LEFT JOIN fc ON fc.day = d::date LEFT JOIN td ON td.day = d::date
         ORDER BY d DESC`;
    },
  },
];
