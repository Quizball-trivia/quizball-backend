import type { Tx } from '../analytics-board.db.js';
import type { TileDef, TileRow } from '../analytics-board.types.js';
import { addDays, georgiaToday } from '../analytics-board.days.js';
import { dayStart, partnerNewPlayers } from '../analytics-board.sql.js';
import { PARTNER_GAME_MAX_SCORE } from '../../partners/partner-games.js';

/**
 * PostHog dashboard "Freecroco players" (2190531). The PostHog tiles read the server's partner_* events; each one maps
 * to the row that event describes: partner_session_started = a launch opened (partner_sessions.redeemed_at),
 * partner_play_started / finished / cancelled = partner_plays, partner_ranked_match_found = partner_ranked_entries
 * attached to a match, score deliveries = partner_score_events. A player is a Freecroco player (partner_players.id).
 * "Last 30 days" is today and the 30 Georgia days before it; Freecroco went live on 2026-11-01, so earlier days are empty.
 */

const SEVEN_DAYS = 'Last 7 days = today and the 6 Georgia days before it.';

const last31 = () => addDays(georgiaToday(), -30);

function fc(tx: Tx, alias: string) {
  return tx.unsafe(`${alias}.partner_slug = 'freecroco' AND ${alias}.environment = 'production'`);
}

function daysFrom(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Long (day, key, n) rows to one row per day with a column per key, keys ordered by their total, gaps filled. */
function wide(rows: readonly { day: string; key: string; n: number | null }[], days: string[], empty: string, fill: number | null = 0): TileRow[] {
  const totals = new Map<string, number>();
  for (const r of rows) totals.set(r.key, (totals.get(r.key) ?? 0) + (r.n ?? 0));
  const keys = [...totals.keys()].sort((a, b) => totals.get(b)! - totals.get(a)! || a.localeCompare(b));
  if (keys.length === 0) keys.push(empty);
  const byDay = new Map<string, TileRow>(days.map((d) => [d, Object.fromEntries([['day', d], ...keys.map((k) => [k, fill])])]));
  for (const r of rows) {
    const row = byDay.get(r.day);
    if (row) row[r.key] = r.n;
  }
  return [...byDay.values()];
}

/**
 * Plays that started on Georgia day `from` - 1 or later, so a play started before `from` that ended inside the range
 * is there for end-time counts. max_score is the cap the play was scored against: ranked uses the points table its
 * match started on.
 */
function playRows(tx: Tx, from: string) {
  return tx`
    SELECT p.id, p.player_id, p.game_id, p.partner_day, p.state, p.score, p.refunded, p.session_id, p.started_at,
           p.finished_at, p.cancelled_at, coalesce(p.finished_at, p.cancelled_at) AS ended_at,
           extract(epoch FROM coalesce(p.finished_at, p.cancelled_at) - p.started_at) * 1000 AS ms,
           CASE WHEN p.game_id = 'ranked' AND rp.version IS NOT NULL
                THEN (SELECT max(v) FROM unnest(rp.margin_winner || ARRAY[rp.penalty_winner, rp.draw_after_penalties, rp.left_not_ahead]) v)
                ELSE ((${JSON.stringify(PARTNER_GAME_MAX_SCORE)}::text)::jsonb ->> p.game_id)::int END AS max_score
      FROM partner_plays p
      LEFT JOIN partner_ranked_entries e ON e.play_id = p.id
      LEFT JOIN partner_ranked_points rp
        ON rp.partner_slug = p.partner_slug AND rp.environment = p.environment AND rp.version = e.points_version
     WHERE ${fc(tx, 'p')} AND p.partner_day >= ${from}::date - 1`;
}

/** Distinct Freecroco players who started a game on Georgia days [from, to]. */
function playersBetween(tx: Tx, from: string, to: string) {
  return tx`
    SELECT count(DISTINCT p.player_id)::int AS players FROM partner_plays p
     WHERE ${fc(tx, 'p')} AND p.partner_day BETWEEN ${from}::date AND ${to}::date`;
}

/** Plays started per game over the last 30 days: distinct players and plays. */
function perGame(tx: Tx) {
  return tx<{ game: string; players: number; plays: number }[]>`
    SELECT p.game_id AS game, count(DISTINCT p.player_id)::int AS players, count(*)::int AS plays FROM partner_plays p
     WHERE ${fc(tx, 'p')} AND p.partner_day >= ${last31()}::date
     GROUP BY p.game_id`;
}

type Long = { day: string; key: string; n: number | null };

export const freecrocoTiles: TileDef[] = [
  {
    id: '14015967', // Freecroco totals: opened vs played (last 30 days)
    async run(tx) {
      const f = last31();
      return tx`
        WITH pl AS (${playRows(tx, f)}),
        per AS (
          SELECT player_id,
                 count(*) FILTER (WHERE started_at >= ${dayStart(tx, f)}) AS n_plays,
                 count(*) FILTER (WHERE finished_at >= ${dayStart(tx, f)}) AS n_finished,
                 count(DISTINCT partner_day) FILTER (WHERE started_at >= ${dayStart(tx, f)}) AS play_days,
                 coalesce(sum(ms) FILTER (WHERE ended_at >= ${dayStart(tx, f)}), 0) AS ms
            FROM pl GROUP BY player_id
        ),
        people AS (
          SELECT player_id FROM per
           WHERE n_plays > 0 OR n_finished > 0 OR ms > 0
          UNION
          SELECT s.player_id FROM partner_sessions s WHERE ${fc(tx, 's')} AND s.redeemed_at >= ${dayStart(tx, f)}
        ),
        x AS (
          SELECT coalesce(per.n_plays, 0) AS n_plays, coalesce(per.n_finished, 0) AS n_finished,
                 coalesce(per.play_days, 0) AS play_days, coalesce(per.ms, 0) AS ms
            FROM people LEFT JOIN per USING (player_id)
        )
        SELECT count(*)::int AS opened,
               count(*) FILTER (WHERE n_plays > 0)::int AS played,
               count(*) FILTER (WHERE n_plays = 0)::int AS opened_never_played,
               round(100.0 * count(*) FILTER (WHERE n_plays > 0) / nullif(count(*), 0), 1)::float8 AS pct_played,
               count(*) FILTER (WHERE n_finished > 0)::int AS finished_a_game,
               count(*) FILTER (WHERE play_days >= 2)::int AS played_on_2plus_days,
               coalesce(sum(n_plays), 0)::int AS total_plays,
               round(sum(n_plays)::numeric / nullif(count(*) FILTER (WHERE n_plays > 0), 0), 1)::float8 AS plays_per_player,
               coalesce(round(sum(ms)::numeric / 60000), 0)::int AS minutes_played,
               round(sum(ms)::numeric / 60000 / nullif(count(*) FILTER (WHERE n_plays > 0), 0), 1)::float8 AS minutes_per_player
          FROM x`;
    },
  },
  {
    id: '14015961', // Freecroco summary per game (last 30 days)
    async run(tx) {
      const f = last31();
      return tx`
        WITH pl AS (${playRows(tx, f)})
        SELECT game_id AS game,
               count(*) FILTER (WHERE started_at >= ${dayStart(tx, f)})::int AS plays,
               count(DISTINCT player_id) FILTER (WHERE started_at >= ${dayStart(tx, f)})::int AS players,
               count(*) FILTER (WHERE finished_at >= ${dayStart(tx, f)})::int AS finished,
               count(*) FILTER (WHERE cancelled_at >= ${dayStart(tx, f)})::int AS cancelled,
               round(avg(score) FILTER (WHERE finished_at >= ${dayStart(tx, f)}), 1)::float8 AS avg_score,
               max(max_score) FILTER (WHERE finished_at >= ${dayStart(tx, f)})::int AS max_points,
               round(100 * avg(score::numeric / nullif(max_score, 0)) FILTER (WHERE finished_at >= ${dayStart(tx, f)}), 1)::float8 AS pct_of_max,
               round(avg(ms) FILTER (WHERE finished_at >= ${dayStart(tx, f)}) / 1000)::int AS avg_seconds,
               coalesce(round(sum(ms) FILTER (WHERE ended_at >= ${dayStart(tx, f)}) / 60000), 0)::int AS total_minutes
          FROM pl
         WHERE started_at >= ${dayStart(tx, f)} OR ended_at >= ${dayStart(tx, f)}
         GROUP BY game_id ORDER BY plays DESC, game`;
    },
  },
  {
    id: '14015962', // Freecroco day by day (last 30 days, newest first)
    async run(tx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH pl AS (${playRows(tx, f)}),
        started AS (
          SELECT partner_day AS day, count(DISTINCT player_id) AS played, count(*) AS plays, count(DISTINCT game_id) AS games
            FROM pl WHERE partner_day >= ${f}::date GROUP BY 1
        ),
        ended AS (
          SELECT (ended_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, sum(ms) AS ms
            FROM pl WHERE ended_at >= ${dayStart(tx, f)} GROUP BY 1
        ),
        opened AS (
          SELECT (s.redeemed_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, count(DISTINCT s.player_id) AS opened
            FROM partner_sessions s WHERE ${fc(tx, 's')} AND s.redeemed_at >= ${dayStart(tx, f)} GROUP BY 1
        ),
        fresh AS (SELECT day, count(*) AS n FROM (${partnerNewPlayers(tx, f, t)}) n GROUP BY day),
        scores AS (
          SELECT day, count(*) FILTER (WHERE k = 'sent') AS sent, count(*) FILTER (WHERE k = 'dead') AS failed
            FROM (
              SELECT (e.sent_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, 'sent' AS k FROM partner_score_events e
               WHERE ${fc(tx, 'e')} AND e.occurred_at >= ${dayStart(tx, f)} - interval '7 days' AND e.sent_at >= ${dayStart(tx, f)}
              UNION ALL
              SELECT (e.dead_at AT TIME ZONE 'Asia/Tbilisi')::date, 'dead' FROM partner_score_events e
               WHERE ${fc(tx, 'e')} AND e.occurred_at >= ${dayStart(tx, f)} - interval '7 days' AND e.dead_at >= ${dayStart(tx, f)}
            ) z GROUP BY day
        )
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               coalesce(o.opened, 0)::int AS opened,
               coalesce(fr.n, 0)::int AS new_players,
               coalesce(st.played, 0)::int AS played,
               coalesce(st.plays, 0)::int AS plays,
               round(st.plays::numeric / nullif(st.played, 0), 1)::float8 AS plays_per_player,
               coalesce(st.games, 0)::int AS games,
               round(en.ms::numeric / 60000)::int AS minutes_played,
               round(en.ms::numeric / 60000 / nullif(st.played, 0), 1)::float8 AS minutes_per_player,
               coalesce(sc.sent, 0)::int AS scores_sent,
               coalesce(sc.failed, 0)::int AS scores_failed
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d
          LEFT JOIN started st ON st.day = d::date
          LEFT JOIN ended en ON en.day = d::date
          LEFT JOIN opened o ON o.day = d::date
          LEFT JOIN fresh fr ON fr.day = d::date
          LEFT JOIN scores sc ON sc.day = d::date
         WHERE o.opened IS NOT NULL OR st.plays IS NOT NULL OR en.ms IS NOT NULL OR sc.day IS NOT NULL
         ORDER BY d DESC`;
    },
  },
  {
    id: '14015973', // Freecroco: how many different games each player tried (last 30 days)
    async run(tx) {
      return tx`
        SELECT x.n::text AS games_tried, count(*)::int AS players
          FROM (SELECT p.player_id, count(DISTINCT p.game_id) AS n FROM partner_plays p
                 WHERE ${fc(tx, 'p')} AND p.partner_day >= ${last31()}::date GROUP BY p.player_id) x
         GROUP BY x.n ORDER BY x.n`;
    },
  },
  {
    id: '12691662', // Freecroco players today
    async run(tx) {
      const t = georgiaToday();
      return playersBetween(tx, t, t);
    },
  },
  {
    id: '12691683', // Freecroco players yesterday
    async run(tx) {
      const y = addDays(georgiaToday(), -1);
      return playersBetween(tx, y, y);
    },
  },
  {
    id: '12691695', // Freecroco players, last 7 days
    note: SEVEN_DAYS,
    async run(tx) {
      return playersBetween(tx, addDays(georgiaToday(), -6), georgiaToday());
    },
  },
  {
    id: '12691706', // Freecroco players, last 30 days
    async run(tx) {
      return playersBetween(tx, last31(), georgiaToday());
    },
  },
  {
    id: '12691712', // Freecroco daily and weekly active players
    async run(tx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH a AS (SELECT DISTINCT p.partner_day AS day, p.player_id FROM partner_plays p
                    WHERE ${fc(tx, 'p')} AND p.partner_day >= ${f}::date - 6)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               (SELECT count(*) FROM a WHERE a.day = d::date)::int AS daily_active_players,
               (SELECT count(DISTINCT a.player_id) FROM a WHERE a.day BETWEEN d::date - 6 AND d::date)::int AS weekly_active_players
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d
         ORDER BY d`;
    },
  },
  {
    id: '12691713', // New Freecroco players per day
    async run(tx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH n AS (SELECT day, count(*)::int AS n FROM (${partnerNewPlayers(tx, f, t)}) x GROUP BY day)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, coalesce(n.n, 0)::int AS new_players
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN n ON n.day = d::date
         ORDER BY d`;
    },
  },
  {
    id: '12691714', // Freecroco launches per day, web vs mobile
    async run(tx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH s AS (SELECT (s.redeemed_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, s.channel FROM partner_sessions s
                    WHERE ${fc(tx, 's')} AND s.redeemed_at >= ${dayStart(tx, f)})
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               count(s.day) FILTER (WHERE s.channel = 'MOBILE')::int AS mobile,
               count(s.day) FILTER (WHERE s.channel = 'WEB')::int AS web
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN s ON s.day = d::date
         GROUP BY d ORDER BY d`;
    },
  },
  {
    id: '12691748', // Freecroco players by language, last 30 days
    async run(tx) {
      return tx`
        SELECT s.language, count(DISTINCT s.player_id)::int AS players FROM partner_sessions s
         WHERE ${fc(tx, 's')} AND s.redeemed_at >= ${dayStart(tx, last31())}
         GROUP BY s.language ORDER BY players DESC, s.language`;
    },
  },
  {
    id: '12691741', // Freecroco players per game, by day (last 14 days)
    async run(tx) {
      const t = georgiaToday();
      const f = addDays(t, -13);
      const rows = await tx<Long[]>`
        SELECT to_char(p.partner_day, 'YYYY-MM-DD') AS day, p.game_id AS key, count(DISTINCT p.player_id)::int AS n
          FROM partner_plays p WHERE ${fc(tx, 'p')} AND p.partner_day BETWEEN ${f}::date AND ${t}::date
         GROUP BY 1, 2`;
      return wide(rows, daysFrom(f, t), 'players');
    },
  },
  {
    id: '12691742', // Freecroco players per game, last 30 days
    async run(tx) {
      const rows = await perGame(tx);
      return rows.map((r) => ({ game: r.game, players: r.players })).sort((a, b) => b.players - a.players || a.game.localeCompare(b.game));
    },
  },
  {
    id: '12691743', // Freecroco plays per game, last 30 days
    async run(tx) {
      const rows = await perGame(tx);
      return rows.map((r) => ({ game: r.game, plays: r.plays })).sort((a, b) => b.plays - a.plays || a.game.localeCompare(b.game));
    },
  },
  {
    id: '12691744', // Freecroco plays per player per day
    async run(tx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH a AS (SELECT p.partner_day AS day, count(*)::numeric / count(DISTINCT p.player_id) AS v FROM partner_plays p
                    WHERE ${fc(tx, 'p')} AND p.partner_day >= ${f}::date GROUP BY 1)
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, coalesce(round(a.v, 2), 0)::float8 AS plays_per_player
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN a ON a.day = d::date
         ORDER BY d`;
    },
  },
  {
    id: '12691745', // Freecroco finished vs cancelled plays (by the day the play ended)
    async run(tx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH e AS (
          SELECT (coalesce(p.finished_at, p.cancelled_at) AT TIME ZONE 'Asia/Tbilisi')::date AS day, p.state FROM partner_plays p
           WHERE ${fc(tx, 'p')} AND p.partner_day >= ${f}::date - 1 AND p.state IN ('finished', 'cancelled')
        )
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               count(e.day) FILTER (WHERE e.state = 'finished')::int AS finished,
               count(e.day) FILTER (WHERE e.state = 'cancelled')::int AS cancelled
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN e ON e.day = d::date
         GROUP BY d ORDER BY d`;
    },
  },
  {
    id: '12691746', // Freecroco cancelled plays by reason
    note: 'The reason is worked out from what is stored for each play (ranked queue and match records, refunds, blocks).',
    async run(tx) {
      const t = georgiaToday();
      const f = last31();
      // Mirrors the labels the server sent: a ranked search ended before a match is search_cancelled when the play
      // was returned and left_before_match when it was used; a ranked match cancelled after it started carries its
      // end cause; other games are returned (refunded), blocked or voided.
      const rows = await tx<Long[]>`
        SELECT to_char((p.cancelled_at AT TIME ZONE 'Asia/Tbilisi')::date, 'YYYY-MM-DD') AS day,
               CASE WHEN p.game_id <> 'ranked'
                      THEN CASE WHEN p.refunded THEN 'returned' WHEN s.end_reason = 'blocked' THEN 'blocked' ELSE 'voided' END
                    WHEN e.terminal_cause = 'blocked' THEN 'blocked'
                    WHEN e.match_id IS NULL AND e.room_match_id IS NULL THEN CASE WHEN p.refunded THEN 'search_cancelled' ELSE 'left_before_match' END
                    ELSE coalesce(e.terminal_cause, 'unknown') END AS key,
               count(*)::int AS n
          FROM partner_plays p
          LEFT JOIN partner_ranked_entries e ON e.play_id = p.id
          LEFT JOIN partner_sessions s ON s.id = p.session_id
         WHERE ${fc(tx, 'p')} AND p.partner_day >= ${f}::date - 1 AND p.state = 'cancelled'
           AND p.cancelled_at >= ${dayStart(tx, f)}
         GROUP BY 1, 2`;
      return wide(rows, daysFrom(f, t), 'cancelled');
    },
  },
  {
    id: '12691747', // Freecroco average score per game, last 30 days
    async run(tx) {
      const f = last31();
      return tx`
        SELECT p.game_id AS game, round(avg(p.score), 1)::float8 AS avg_score FROM partner_plays p
         WHERE ${fc(tx, 'p')} AND p.partner_day >= ${f}::date - 1 AND p.state = 'finished' AND p.finished_at >= ${dayStart(tx, f)}
         GROUP BY p.game_id ORDER BY avg_score DESC, game`;
    },
  },
  {
    id: '12691773', // Freecroco score as % of maximum, per game (finished in the last 30 days)
    async run(tx) {
      const f = last31();
      return tx`
        SELECT game_id AS game, count(*)::int AS plays, round(avg(score), 1)::float8 AS avg_score,
               round(100 * avg(score::numeric / nullif(max_score, 0)), 1)::float8 AS pct_of_max
          FROM (${playRows(tx, f)}) pl
         WHERE state = 'finished' AND finished_at >= ${dayStart(tx, f)}
         GROUP BY game_id ORDER BY plays DESC, game`;
    },
  },
  {
    id: '12691751', // Freecroco ranked matches: other players vs bots
    async run(tx) {
      const t = georgiaToday();
      const f = last31();
      const rows = await tx<Long[]>`
        ${rankedMatches(tx, f)}
        SELECT to_char(day, 'YYYY-MM-DD') AS day, opponent AS key, count(*)::int AS n FROM rm GROUP BY 1, 2`;
      return wide(rows, daysFrom(f, t), 'bot');
    },
  },
  {
    id: '12691752', // Freecroco ranked results (finished ranked plays by outcome)
    async run(tx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH r AS (
          SELECT (p.finished_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, e.outcome
            FROM partner_plays p JOIN partner_ranked_entries e ON e.play_id = p.id
           WHERE ${fc(tx, 'p')} AND p.game_id = 'ranked' AND p.state = 'finished'
             AND p.partner_day >= ${f}::date - 1 AND p.finished_at >= ${dayStart(tx, f)}
        )
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               count(r.day) FILTER (WHERE r.outcome = 'loss')::int AS loss,
               count(r.day) FILTER (WHERE r.outcome = 'win')::int AS win,
               count(r.day) FILTER (WHERE r.outcome = 'draw')::int AS draw
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN r ON r.day = d::date
         GROUP BY d ORDER BY d`;
    },
  },
  {
    id: '12691761', // Freecroco ranked queue wait (median ms, by opponent)
    note: 'Wait runs from joining the ranked queue to the match start, so it can read a fraction of a second shorter.',
    async run(tx) {
      const t = georgiaToday();
      const f = last31();
      const rows = await tx<Long[]>`
        ${rankedMatches(tx, f)}
        SELECT to_char(day, 'YYYY-MM-DD') AS day, opponent AS key,
               round(percentile_cont(0.5) WITHIN GROUP (ORDER BY wait_ms))::int AS n
          FROM rm GROUP BY 1, 2`;
      return wide(rows, daysFrom(f, t), 'bot', null);
    },
  },
  {
    id: '12691764', // Freecroco blocks and unblocks
    async run(tx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH a AS (
          SELECT (coalesce((a.after ->> 'at')::timestamptz, a.at) AT TIME ZONE 'Asia/Tbilisi')::date AS day,
                 a.before ->> 'status' AS was, a.after ->> 'status' AS now
            FROM partner_audit a
           WHERE ${fc(tx, 'a')} AND a.action IN ('player.block', 'player.unblock') AND a.at >= ${dayStart(tx, f)} - interval '1 day'
        )
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               count(a.day) FILTER (WHERE a.was = 'active' AND a.now = 'blocked')::int AS blocked,
               count(a.day) FILTER (WHERE a.was = 'blocked' AND a.now = 'active')::int AS unblocked
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN a ON a.day = d::date
         GROUP BY d ORDER BY d`;
    },
  },
  {
    id: '12691762', // Freecroco score deliveries: delivered vs failed
    note: 'A score that failed, was resent and failed again counts once, on the day it last failed.',
    async run(tx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH e AS (
          SELECT (e.sent_at AT TIME ZONE 'Asia/Tbilisi')::date AS sent_day, (e.dead_at AT TIME ZONE 'Asia/Tbilisi')::date AS dead_day
            FROM partner_score_events e
           WHERE ${fc(tx, 'e')} AND e.occurred_at >= ${dayStart(tx, f)} - interval '7 days'
             AND (e.sent_at >= ${dayStart(tx, f)} OR e.dead_at >= ${dayStart(tx, f)})
        )
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               (SELECT count(*) FROM e WHERE e.sent_day = d::date)::int AS delivered,
               (SELECT count(*) FROM e WHERE e.dead_day = d::date)::int AS failed
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d
         ORDER BY d`;
    },
  },
  {
    id: '12691763', // Freecroco score delivery failures by error
    note: 'A score that failed, was resent and failed again counts once, with its last error.',
    async run(tx) {
      const t = georgiaToday();
      const f = last31();
      const rows = await tx<Long[]>`
        SELECT to_char((e.dead_at AT TIME ZONE 'Asia/Tbilisi')::date, 'YYYY-MM-DD') AS day,
               coalesce(e.last_error, 'unknown') AS key, count(*)::int AS n
          FROM partner_score_events e
         WHERE ${fc(tx, 'e')} AND e.occurred_at >= ${dayStart(tx, f)} - interval '7 days' AND e.dead_at >= ${dayStart(tx, f)}
         GROUP BY 1, 2`;
      return wide(rows, daysFrom(f, t), 'failed');
    },
  },
];

/** CTE rm: one row per Freecroco ranked entry that got a match, with the match day, queue wait and opponent kind. */
function rankedMatches(tx: Tx, from: string) {
  return tx`
    WITH rm AS (
      SELECT (m.started_at AT TIME ZONE 'Asia/Tbilisi')::date AS day,
             extract(epoch FROM m.started_at - e.created_at) * 1000 AS wait_ms,
             CASE WHEN o.partner_slug IS NOT NULL THEN 'partner' WHEN o.is_ai THEN 'bot' ELSE 'member' END AS opponent
        FROM partner_ranked_entries e
        JOIN matches m ON m.id = e.match_id
        LEFT JOIN LATERAL (
          SELECT u.partner_slug, u.is_ai FROM match_players mp JOIN users u ON u.id = mp.user_id
           WHERE mp.match_id = e.match_id AND mp.user_id <> e.user_id LIMIT 1
        ) o ON true
       WHERE ${fc(tx, 'e')} AND e.match_id IS NOT NULL
         AND e.created_at >= ${dayStart(tx, from)} - interval '1 day' AND m.started_at >= ${dayStart(tx, from)}
      UNION ALL
      SELECT (m.created_at AT TIME ZONE 'Asia/Tbilisi')::date,
             extract(epoch FROM m.created_at - e.created_at) * 1000,
             CASE WHEN o.partner_slug IS NOT NULL THEN 'partner' WHEN o.is_ai THEN 'bot' ELSE 'member' END
        FROM partner_ranked_entries e
        JOIN room_matches m ON m.id = e.room_match_id
        LEFT JOIN LATERAL (
          SELECT u.partner_slug, u.is_ai FROM room_seats s JOIN users u ON u.id = s.user_id
           WHERE s.match_id = e.room_match_id AND s.user_id <> e.user_id LIMIT 1
        ) o ON true
       WHERE ${fc(tx, 'e')} AND e.created_at >= ${dayStart(tx, from)} - interval '1 day' AND m.created_at >= ${dayStart(tx, from)}
    )`;
}
