import type { Tx } from '../analytics-board.db.js';
import type { TileDef } from '../analytics-board.types.js';
import { addDays, georgiaToday, weekStart } from '../analytics-board.days.js';
import {
  type Ctx, dayStart, eligible, partnerPlayersTotal, plays, realIdentity,
} from '../analytics-board.sql.js';

/**
 * PostHog dashboards "Players & Guests — activity" (2143728), "Quizball Engagement & Retention" (1650460) and
 * "Player Engagement & Session Stats" (1651773). Tile ids are the PostHog insight ids; column names match the saved
 * PostHog queries. Players = people who started any game (plays()); "matches" are the classic match games recorded
 * in the matches table (ranked, Tic Tac Toe, Auction, friendly, party quiz), which is what PostHog's match_started
 * covered. PostHog's "last 30 days" is today and the 30 Georgia days before it.
 */

const LAST_31 = 'Last 30 days = today and the 30 Georgia days before it.';
const SINCE_SEP21 = '2026-09-21';

const last31 = () => addDays(georgiaToday(), -30);
const weeks13 = () => addDays(weekStart(georgiaToday()), -7 * 12);
const sinceMay = () => '2026-05-01';
const sinceSep21 = () => SINCE_SEP21;
const retentionFrom = () => addDays(weekStart(georgiaToday()), -7 * 8);

const MATCH_MODE = `CASE m.game_variant WHEN 'football_grid' THEN 'tic_tac_toe' WHEN 'ranked_sim' THEN 'ranked'
  WHEN 'friendly_party_quiz' THEN 'party_quiz' WHEN 'friendly_possession' THEN 'friendly' ELSE m.game_variant END`;
const CLASSIC_MODES = `('tic_tac_toe', 'ranked', 'auction', 'party_quiz', 'friendly')`;

/** A member's name for the Top 15 tables: the nickname, never the email. */
const PLAYER_NAME = (a: string) => `coalesce(nullif(${a}.nickname, ''), 'member ' || left(${a}.id::text, 8))`;

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
function countryName(code: unknown): string {
  if (typeof code !== 'string' || !/^[A-Z]{2}$/.test(code)) return 'Unknown';
  try { return regionNames.of(code) ?? code; } catch { return code; }
}

/** One row per real human seat in a classic match started in [from, to]; guest accounts count as their own player. */
function matchSeats(tx: Tx, ctx: Ctx, from: string, to: string) {
  return tx`
    SELECT m.id AS match_id, mp.user_id, u.is_guest, ${tx.unsafe(MATCH_MODE)} AS mode, m.status,
           (m.started_at AT TIME ZONE 'Asia/Tbilisi')::date AS start_day,
           (m.ended_at AT TIME ZONE 'Asia/Tbilisi')::date AS end_day
      FROM matches m
      JOIN match_players mp ON mp.match_id = m.id
      JOIN users u ON u.id = mp.user_id AND ${eligible(tx, 'u', ctx)}
     WHERE NOT m.is_dev AND m.started_at >= ${dayStart(tx, from)} AND m.started_at < ${dayStart(tx, to)} + interval '1 day'
  `;
}

/**
 * plays() with the number of games each row stands for (plays() has one row per person, day and game). Same people
 * and exclusions as plays(); a Freecroco launch is one game.
 */
function playCounts(tx: Tx, ctx: Ctx, from: string, to: string) {
  return tx`
    SELECT p.day, rp.person, CASE WHEN p.kind = 'registered' THEN 2 ELSE 1 END AS access, p.mode, p.plays
      FROM audience.player_days p
      LEFT JOIN guest_journeys gj
        ON gj.guest_id = (CASE WHEN p.ident ~ '^g:[0-9a-f]{8}-[0-9a-f]{4}-' THEN substr(p.ident, 3)::uuid END)
      LEFT JOIN users lu ON lu.id = gj.linked_user_id AND NOT lu.is_guest AND ${eligible(tx, 'lu', ctx)}
      CROSS JOIN LATERAL (SELECT CASE WHEN lu.id IS NOT NULL THEN 'u:' || lu.id::text ELSE p.ident END AS person) rp
      LEFT JOIN users mu ON mu.id = (CASE WHEN rp.person LIKE 'u:%' THEN substr(rp.person, 3)::uuid END)
     WHERE p.day BETWEEN ${from}::date AND ${to}::date
       AND (rp.person NOT LIKE 'u:%' OR (mu.id IS NOT NULL AND NOT mu.is_guest AND ${eligible(tx, 'mu', ctx)}))
       AND (gj.linked_user_id IS NULL OR lu.id IS NOT NULL)
    UNION ALL
    SELECT (s.started_at AT TIME ZONE 'Asia/Tbilisi')::date, 'p:' || s.player_id::text, 3, 'freecroco:' || s.game_id, 1
      FROM partner_plays s
     WHERE s.partner_slug = 'freecroco' AND s.environment = 'production'
       AND s.started_at >= ${dayStart(tx, from)} AND s.started_at < ${dayStart(tx, to)} + interval '1 day'
  `;
}

/** Per member and day in [from, to]: classic matches started and daily challenges done (a member's guest games count). */
function memberDays(tx: Tx, ctx: Ctx, from: string, to: string) {
  return tx`
    SELECT substr(person, 3)::uuid AS user_id, day,
           coalesce(sum(plays) FILTER (WHERE mode IN ${tx.unsafe(CLASSIC_MODES)}), 0) AS matches,
           coalesce(sum(plays) FILTER (WHERE mode LIKE 'daily:%'), 0) AS dailies
      FROM (${playCounts(tx, ctx, from, to)}) x WHERE person LIKE 'u:%' GROUP BY 1, 2`;
}

export const playersTiles: TileDef[] = [
  // ---- Players & Guests — activity (2143728) ----
  {
    id: '12287509', // Total users — registered vs guests (all time)
    note: 'Guests are counted from 21 Sep 2026, when guest tracking started, including guests who later signed up.',
    async run(tx, ctx) {
      return tx`
        SELECT 'registered accounts' AS kind,
               (SELECT count(*) FROM users u WHERE NOT u.is_guest AND ${eligible(tx, 'u', ctx)})::int AS users
        UNION ALL
        SELECT 'guest journeys (played)', (
          SELECT count(*)::int FROM guest_journeys gj LEFT JOIN users lu ON lu.id = gj.linked_user_id
           WHERE gj.first_play_at IS NOT NULL AND (gj.linked_user_id IS NULL OR (lu.id IS NOT NULL AND ${realIdentity(tx, 'lu', ctx)})))
        UNION ALL
        SELECT 'Freecroco players', (${partnerPlayersTotal(tx)})::int`;
    },
  },
  {
    id: '12287510', // DAU — members vs guests
    note: `${LAST_31} Someone who played as a guest and then as a member that day counts in both groups, once in the total.`,
    from: last31,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH a AS (SELECT day, person, bool_or(access = 2) AS m, bool_or(access = 1) AS g, bool_or(access = 3) AS fc FROM (${plays(tx, ctx, f, t)}) x GROUP BY day, person)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               count(a.person) FILTER (WHERE a.m)::int AS members,
               count(a.person) FILTER (WHERE a.g)::int AS guests,
               count(a.person) FILTER (WHERE a.fc)::int AS freecroco,
               count(a.person)::int AS total
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN a ON a.day = d::date
         GROUP BY d ORDER BY d`;
    },
  },
  {
    id: '12287511', // WAU — members vs guests (Monday weeks, this week + 12 before)
    from: weeks13,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = weeks13();
      return tx`
        WITH a AS (SELECT date_trunc('week', day)::date AS week, person, bool_or(access = 2) AS m, bool_or(access = 1) AS g, bool_or(access = 3) AS fc
                     FROM (${plays(tx, ctx, f, t)}) x GROUP BY 1, person)
        SELECT to_char(w::date, 'YYYY-MM-DD') AS week,
               count(a.person) FILTER (WHERE a.m)::int AS members,
               count(a.person) FILTER (WHERE a.g)::int AS guests,
               count(a.person) FILTER (WHERE a.fc)::int AS freecroco,
               count(a.person)::int AS total
          FROM generate_series(${f}::date, ${t}::date, interval '7 days') w LEFT JOIN a ON a.week = w::date
         GROUP BY w ORDER BY w`;
    },
  },
  {
    id: '12287512', // MAU — members vs guests since May 2026
    from: sinceMay,
    async run(tx, ctx) {
      return tx`
        WITH a AS (SELECT date_trunc('month', day)::date AS month, person, bool_or(access = 2) AS m, bool_or(access = 1) AS g, bool_or(access = 3) AS fc
                     FROM (${plays(tx, ctx, sinceMay(), georgiaToday())}) x GROUP BY 1, person)
        SELECT to_char(month, 'YYYY-MM-DD') AS month,
               count(*) FILTER (WHERE m)::int AS members,
               count(*) FILTER (WHERE g)::int AS guests,
               count(*) FILTER (WHERE fc)::int AS freecroco,
               count(*)::int AS total
          FROM a GROUP BY month ORDER BY month`;
    },
  },
  {
    id: '12287513', // Guest share of active players (%) since Sep 21
    from: sinceSep21,
    async run(tx, ctx) {
      const t = georgiaToday();
      return tx`
        WITH a AS (SELECT day, person, bool_or(access = 2) AS m, bool_or(access = 1) AS g, bool_or(access = 3) AS fc FROM (${plays(tx, ctx, SINCE_SEP21, t)}) x GROUP BY day, person)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               round(100.0 * count(a.person) FILTER (WHERE a.g) / nullif(count(a.person), 0), 1)::float AS guest_pct
          FROM generate_series(${SINCE_SEP21}::date, ${t}::date, interval '1 day') d LEFT JOIN a ON a.day = d::date
         GROUP BY d ORDER BY d`;
    },
  },
  {
    id: '12287526', // Matches per active player per day
    note: `${LAST_31} Counts classic matches (ranked, Tic Tac Toe, Auction, friendly, party quiz) per player who started one.`,
    from: last31,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH n AS (SELECT day, person, sum(plays) AS n FROM (${playCounts(tx, ctx, f, t)}) x
                    WHERE mode IN ${tx.unsafe(CLASSIC_MODES)} GROUP BY 1, 2)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS d,
               coalesce(round(avg(n.n), 1), 0)::float AS avg_matches,
               coalesce(round(percentile_cont(0.5) WITHIN GROUP (ORDER BY n.n)::numeric, 1), 0)::float AS median_matches,
               count(n.person)::int AS players
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN n ON n.day = d::date
         GROUP BY d ORDER BY d`;
    },
  },
  {
    id: '12287527', // What players do — activity mix since Sep 21
    note: 'Campaign quizzes are not recorded in the database, so that row is missing; "other games" is every other game.',
    from: sinceSep21,
    async run(tx, ctx) {
      return tx`
        WITH a AS (
          SELECT CASE WHEN mode IN ${tx.unsafe(CLASSIC_MODES)} THEN 'matches'
                      WHEN mode LIKE 'daily:%' THEN 'daily challenges' ELSE 'other games' END AS activity,
                 person, max(access) AS access
            FROM (${plays(tx, ctx, SINCE_SEP21, georgiaToday())}) x WHERE access < 3 GROUP BY 1, person)
        SELECT activity,
               count(*) FILTER (WHERE access = 2)::int AS members,
               count(*) FILTER (WHERE access = 1)::int AS guests,
               count(*)::int AS total
          FROM a GROUP BY activity ORDER BY total DESC`;
    },
  },
  {
    id: '12287528', // Matches by mode — guests vs members since Sep 21
    async run(tx, ctx) {
      return tx`
        WITH s AS (${matchSeats(tx, ctx, SINCE_SEP21, georgiaToday())})
        SELECT mode,
               count(DISTINCT match_id) FILTER (WHERE NOT is_guest)::int AS member_matches,
               count(DISTINCT match_id) FILTER (WHERE is_guest)::int AS guest_matches,
               count(DISTINCT user_id) FILTER (WHERE is_guest)::int AS guest_players
          FROM s GROUP BY mode ORDER BY member_matches DESC, mode`;
    },
  },
  {
    id: '12287529', // Active players by country since Sep 21 (top 15)
    note: "A member's country is the one on their profile (set from where they signed up); a guest's is where they first visited.",
    from: sinceSep21,
    async run(tx, ctx) {
      const rows = await tx`
        WITH a AS (SELECT person, max(access) AS access FROM (${plays(tx, ctx, SINCE_SEP21, georgiaToday())}) x
                    WHERE access < 3 GROUP BY person),
        located AS (
          SELECT a.person, a.access, upper(coalesce(nullif(mu.country, ''), nullif(gj.country, ''), nullif(gu.country, ''))) AS country
            FROM a
            LEFT JOIN users mu ON mu.id = (CASE WHEN a.person LIKE 'u:%' THEN substr(a.person, 3)::uuid END)
            LEFT JOIN guest_journeys gj
              ON gj.guest_id = (CASE WHEN a.person ~ '^g:[0-9a-f]{8}-[0-9a-f]{4}-' THEN substr(a.person, 3)::uuid END)
            -- A guest who only played with a guest account (online games) has its country there, not on a journey.
            LEFT JOIN user_identities gi ON gi.provider = 'guest' AND gj.country IS NULL
              AND gi.subject = (CASE WHEN a.person ~ '^g:[0-9a-f]{8}-[0-9a-f]{4}-' THEN substr(a.person, 3) END)
            LEFT JOIN users gu ON gu.id = coalesce(gi.user_id, CASE WHEN a.person LIKE 'g:acct:%' THEN substr(a.person, 8)::uuid END)
        )
        SELECT country, count(*)::int AS players, count(*) FILTER (WHERE access = 1)::int AS guests
          FROM located GROUP BY country ORDER BY players DESC, country LIMIT 15`;
      return rows.map((r) => ({ country: countryName(r.country), players: r.players as number, guests: r.guests as number }));
    },
  },

  // ---- Quizball Engagement & Retention (1650460) ----
  {
    id: '8967872', // DAU / WAU (match_completed)
    note: `${LAST_31} Players who finished a classic match that day (DAU) or in the 7 days up to it (WAU). PostHog stopped receiving this event on 31 Oct.`,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH c AS (SELECT DISTINCT end_day AS day, user_id FROM (${matchSeats(tx, ctx, addDays(f, -7), t)}) s
                    WHERE status = 'completed' AND end_day BETWEEN ${addDays(f, -6)}::date AND ${t}::date)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               count(DISTINCT c.user_id) FILTER (WHERE c.day = d::date)::int AS dau,
               count(DISTINCT c.user_id)::int AS wau
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d
          LEFT JOIN c ON c.day BETWEEN d::date - 6 AND d::date
         GROUP BY d ORDER BY d`;
    },
  },
  {
    id: '8967873', // Player Retention (weekly, first-time cohorts, 9 periods)
    note: 'Cohort = the Monday week of a player\'s first game ever, and a return is any later game (PostHog used finished classic matches, an event it stopped receiving on 31 Oct). A member\'s guest games count. Freecroco players are not included.',
    from: retentionFrom,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = retentionFrom();
      const thisWeek = weekStart(t);
      return tx`
        WITH x AS (SELECT DISTINCT date_trunc('week', day)::date AS wk, person FROM (${plays(tx, ctx, f, t)}) p WHERE access < 3),
        persons AS (SELECT DISTINCT person FROM x),
        firsts AS (
          SELECT person, min(first_day) AS first_day FROM (
            SELECT q.person, fd.first_day FROM persons q JOIN audience.ident_first_day fd ON fd.ident = q.person
            UNION ALL
            SELECT q.person, fd.first_day FROM persons q
              JOIN guest_journeys g ON g.linked_user_id = (CASE WHEN q.person LIKE 'u:%' THEN substr(q.person, 3)::uuid END)
              JOIN audience.ident_first_day fd ON fd.ident = 'g:' || g.guest_id::text) z
          GROUP BY person),
        cohort AS (SELECT person, date_trunc('week', first_day)::date AS wk FROM firsts WHERE first_day >= ${f}::date),
        grid AS (SELECT c.wk AS cohort, (x.wk - c.wk) / 7 AS k, count(*) AS n
                   FROM cohort c JOIN x ON x.person = c.person AND x.wk >= c.wk GROUP BY 1, 2),
        size AS (SELECT wk, count(*) AS n FROM cohort GROUP BY wk),
        cells AS (
          SELECT w::date AS cohort, coalesce(s.n, 0) AS size, kk.k,
                 CASE WHEN w::date + 7 * kk.k <= ${thisWeek}::date AND s.n > 0
                      THEN round(100.0 * coalesce(g.n, 0) / s.n, 1)::float END AS pct
            FROM generate_series(${f}::date, ${thisWeek}::date, interval '7 days') w
            CROSS JOIN generate_series(0, 8) kk(k)
            LEFT JOIN size s ON s.wk = w::date
            LEFT JOIN grid g ON g.cohort = w::date AND g.k = kk.k)
        SELECT to_char(cohort, 'YYYY-MM-DD') AS cohort, max(size)::int AS cohort_size,
               max(pct) FILTER (WHERE k = 0) AS p0, max(pct) FILTER (WHERE k = 1) AS p1, max(pct) FILTER (WHERE k = 2) AS p2,
               max(pct) FILTER (WHERE k = 3) AS p3, max(pct) FILTER (WHERE k = 4) AS p4, max(pct) FILTER (WHERE k = 5) AS p5,
               max(pct) FILTER (WHERE k = 6) AS p6, max(pct) FILTER (WHERE k = 7) AS p7, max(pct) FILTER (WHERE k = 8) AS p8
          FROM cells GROUP BY cohort ORDER BY cohort`;
    },
  },
  {
    id: '8967874', // Player Stickiness — players by number of days active in the last 30 days
    note: `${LAST_31} Players = people who started any game (Freecroco not included); PostHog counted finished classic matches.`,
    from: last31,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH a AS (SELECT person, count(DISTINCT day) AS days FROM (${plays(tx, ctx, f, t)}) x WHERE access < 3 GROUP BY person)
        SELECT CASE WHEN n = 1 THEN '1 day' ELSE n || ' days' END AS days_active, count(a.person)::int AS players
          FROM generate_series(1, ${t}::date - ${f}::date + 1) n LEFT JOIN a ON a.days = n
         GROUP BY n ORDER BY n`;
    },
  },
  {
    id: '8967875', // Most Popular Game Modes
    note: `${LAST_31} Games started per game; the database does not record menu clicks, which PostHog counted.`,
    from: last31,
    async run(tx, ctx) {
      return tx`
        SELECT CASE WHEN mode LIKE 'daily:%' THEN 'daily_challenge' ELSE regexp_replace(mode, '^(room|duel):', '') END AS mode,
               sum(plays)::int AS games
          FROM (${playCounts(tx, ctx, last31(), georgiaToday())}) x
         WHERE access < 3
         GROUP BY 1 ORDER BY games DESC, mode`;
    },
  },
  {
    id: '8967876', // Daily Challenge Participation
    note: `${LAST_31} A guest counts once they finish; only members' starts are recorded.`,
    from: last31,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH done AS (SELECT DISTINCT day, person FROM (${plays(tx, ctx, f, t)}) x WHERE mode LIKE 'daily:%'),
        served AS (
          SELECT DISTINCT (s.served_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, 'u:' || s.user_id::text AS person
            FROM daily_challenge_served_questions s
            JOIN users u ON u.id = s.user_id AND NOT u.is_guest AND ${eligible(tx, 'u', ctx)}
           WHERE s.served_at >= ${dayStart(tx, f)} AND s.served_at < ${dayStart(tx, t)} + interval '1 day'),
        started AS (SELECT day, count(*) AS n FROM (SELECT day, person FROM done UNION SELECT day, person FROM served) z GROUP BY day),
        completed AS (SELECT day, count(*) AS n FROM done GROUP BY day)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               coalesce(started.n, 0)::int AS dc_players, coalesce(completed.n, 0)::int AS dc_completers
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d
          LEFT JOIN started ON started.day = d::date LEFT JOIN completed ON completed.day = d::date
         ORDER BY d`;
    },
  },

  // ---- Player Engagement & Session Stats (1651773) ----
  {
    id: '8975536', // Top 15 — Recurring users / days active (members)
    note: `${LAST_31} Active days are days with a game; PostHog also counted days with only page visits. Matches are classic matches.`,
    from: last31,
    async run(tx, ctx) {
      const d = memberDays(tx, ctx, last31(), georgiaToday());
      return tx`
        WITH top AS (
          SELECT user_id, count(*) AS active_days, max(day) - min(day) + 1 AS span_days, sum(matches) AS matches,
                 min(day) AS first_day, max(day) AS last_day
            FROM (${d}) x GROUP BY user_id
           ORDER BY count(*) DESC, round(100.0 * count(*) / (max(day) - min(day) + 1)) DESC, sum(matches) DESC, user_id
           LIMIT 15)
        SELECT ${tx.unsafe(PLAYER_NAME('u'))} AS player, top.active_days::int, top.span_days::int,
               round(100.0 * top.active_days / top.span_days)::int AS pct_days_active, top.matches::int,
               to_char(top.first_day, 'YYYY-MM-DD') AS first_day, to_char(top.last_day, 'YYYY-MM-DD') AS last_day
          FROM top JOIN users u ON u.id = top.user_id
         ORDER BY top.active_days DESC, pct_days_active DESC, top.matches DESC`;
    },
  },
  {
    id: '8975543', // Top 15 — Games played (members)
    note: `${LAST_31} Classic matches and their answers; active days are days with any game.`,
    from: last31,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH top AS (
          SELECT user_id, sum(matches) AS matches_started, sum(dailies) AS dailies_done, count(*) AS active_days
            FROM (${memberDays(tx, ctx, f, t)}) x GROUP BY user_id
           ORDER BY sum(matches) DESC, user_id LIMIT 15),
        seats AS (
          SELECT mp.user_id, m.id, m.status FROM top
            JOIN match_players mp ON mp.user_id = top.user_id
            JOIN matches m ON m.id = mp.match_id AND NOT m.is_dev
             AND m.started_at >= ${dayStart(tx, f)} AND m.started_at < ${dayStart(tx, t)} + interval '1 day'),
        answers AS (SELECT s.user_id, count(*) AS n FROM seats s JOIN match_answers a ON a.match_id = s.id AND a.user_id = s.user_id
                     GROUP BY s.user_id),
        completed AS (SELECT user_id, count(*) AS n FROM seats WHERE status = 'completed' GROUP BY user_id)
        SELECT ${tx.unsafe(PLAYER_NAME('u'))} AS player, top.matches_started::int,
               coalesce(completed.n, 0)::int AS matches_completed, top.dailies_done::int,
               coalesce(answers.n, 0)::int AS answers, top.active_days::int
          FROM top JOIN users u ON u.id = top.user_id
          LEFT JOIN completed ON completed.user_id = top.user_id LEFT JOIN answers ON answers.user_id = top.user_id
         ORDER BY top.matches_started DESC, player`;
    },
  },
  {
    id: '8975544', // Platform Averages — members (30d)
    note: `${LAST_31} Session length and time per player need web tracking, so only the game-based averages are shown. These are plain per-member averages; PostHog's query gave its most active players extra weight, so its averages read higher.`,
    from: last31,
    async run(tx, ctx) {
      return tx`
        WITH u AS (SELECT user_id, count(*) AS days, sum(matches) AS matches
                     FROM (${memberDays(tx, ctx, last31(), georgiaToday())}) x GROUP BY user_id)
        SELECT count(*)::int AS real_players,
               round(avg(days), 1)::float AS avg_active_days,
               round(avg(matches), 1)::float AS avg_matches_per_user
          FROM u`;
    },
  },
  {
    id: '8975553', // Engagement over time — players, matches, dailies (30d)
    note: `${LAST_31} Active players = people who started a game (PostHog counted page visitors). Matches count once per player in them.`,
    from: last31,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH p AS (
          SELECT day, count(DISTINCT person) AS active,
                 coalesce(sum(plays) FILTER (WHERE mode IN ${tx.unsafe(CLASSIC_MODES)}), 0) AS started,
                 coalesce(sum(plays) FILTER (WHERE mode LIKE 'daily:%'), 0) AS dailies
            FROM (${playCounts(tx, ctx, f, t)}) x GROUP BY day),
        completed AS (SELECT end_day AS day, count(*) AS n FROM (${matchSeats(tx, ctx, addDays(f, -1), t)}) s
                       WHERE status = 'completed' GROUP BY 1)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               coalesce(p.active, 0)::int AS active_players,
               coalesce(p.started, 0)::int AS matches_started,
               coalesce(completed.n, 0)::int AS matches_completed,
               coalesce(p.dailies, 0)::int AS daily_challenges_done
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d
          LEFT JOIN p ON p.day = d::date LEFT JOIN completed ON completed.day = d::date
         ORDER BY d`;
    },
  },
  {
    id: '9051490', // Unique Matches per Day (distinct match id)
    note: `${LAST_31} Classic matches with at least one real player. PostHog stopped receiving finished matches on 31 Oct.`,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH s AS (${matchSeats(tx, ctx, addDays(f, -1), t)}),
        started AS (SELECT start_day AS day, count(DISTINCT match_id) AS n FROM s GROUP BY 1),
        completed AS (SELECT end_day AS day, count(DISTINCT match_id) AS n FROM s WHERE status = 'completed' GROUP BY 1)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               coalesce(started.n, 0)::int AS unique_matches_started,
               coalesce(completed.n, 0)::int AS unique_matches_completed
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d
          LEFT JOIN started ON started.day = d::date LEFT JOIN completed ON completed.day = d::date
         ORDER BY d`;
    },
  },
];
