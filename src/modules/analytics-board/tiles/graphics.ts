import type { Tx } from '../analytics-board.db.js';
import { addDays, georgiaToday } from '../analytics-board.days.js';
import type { TileDef } from '../analytics-board.types.js';
import { dayStart, realIdentity, type Ctx } from '../analytics-board.sql.js';

/**
 * Which version of a game players saw, 2D or 3D, and why: the web's `graphics_view` (src/lib/graphics/graphicsView.ts
 * there), sent once per game and tab and again on every change. Website only: Freecroco's pages and the apps send nothing.
 */
const WINDOW = 'Last 7 days = today and the 6 Georgia days before it. Website only. A player counts once per game.';

const GAMES: Record<string, string> = {
  auction: 'Auction', zone_match: 'Kick Off', football_grid: 'Tic Tac Toe', grid_daily: 'Daily Tic Tac Toe', sky_shot: 'Longshot',
  daily: 'Other daily games', darts501: 'Darts 501', tenable: 'Tenable', shared_player: 'Played for Both', aproximado: 'Closest Wins',
  name_chain: 'Name Chain', dato_falso: 'Odd One Out', buscaminas: 'Minesweeper', pistas: 'Who Am I?', minuto: 'What Minute?',
  ultimo: 'Last Answer Standing', countdown: 'Countdown', career_path: 'Career Path', conexiones: 'Connections', football_race: 'Horserace', draft: 'Draft',
  codenames: 'Codenames', football_treble: 'Football Treble',
};
const REASONS: Record<string, string> = {
  no_webgl2: 'Browser too old for 3D', refused: 'Browser refuses 3D: graphics card off, blocked or missing', software: 'No graphics card in use, the processor draws',
  probe_error: 'The 3D check failed', crawl: 'Too slow: under 10 frames a second for 6 seconds', crash: 'The 3D broke', context_lost: 'Browser took the graphics card away', unknown: 'Not known',
};
const TROUBLES: Record<string, string> = {
  ...REASONS, slow_load: 'No 3D picture after 15 seconds', left_early: 'Left before the first 3D picture',
  quality_changed: 'Quality lowered in the middle of a game',
};

/** A daily played alone is its game's id with `_daily`. */
const DAILY = Object.fromEntries(['darts501', 'tenable', 'countdown', 'career_path', 'aproximado', 'minuto', 'shared_player', 'name_chain', 'pistas', 'buscaminas', 'dato_falso']
  .map((id) => [`${id}_daily`, `${GAMES[id]} (daily)`]));
const GAME_NAMES = { ...GAMES, ...DAILY, name_chain_practice: 'Name Chain (practice)' };

/** `code` in words; a code this list does not know yet stays as it is. */
const words = (tx: Tx, code: string, map: Record<string, string>) => tx`coalesce(${tx.json(map)}::jsonb ->> (${tx.unsafe(code)}), ${tx.unsafe(code)}, 'Not known')`;
const since = (tx: Tx, days: number) => dayStart(tx, addDays(georgiaToday(), 1 - days));

/** The events of real visitors: no robots, no team. */
const seen = (tx: Tx, ctx: Ctx, days: number) => tx`
  SELECT e.distinct_id AS who, e.ts, e.os, e.browser, e.device_type AS device, e.props->>'game' AS game, e.props->>'phase' AS phase, e.props->>'drew' = 'true' AS drew, e.props->>'shown' AS shown,
         e.props->>'reason' AS reason, e.props->>'card' AS card, e.props->>'earlier' = 'true' AS earlier, nullif(e.props->>'in_app', 'no') AS in_app
    FROM analytics.events e LEFT JOIN users u ON u.id = e.user_id
   WHERE e.event = 'graphics_view' AND e.ts >= ${since(tx, days)} AND e.props->>'game' IS NOT NULL
     AND coalesce(e.props->>'$raw_user_agent', '') !~* 'bot|crawl|spider|headless|lighthouse'
     AND (u.id IS NULL OR (${realIdentity(tx, 'u', ctx)}))`;

/** What a row of `outcomes` stands for, beside the player. */
const PER = { game: 'game', device: 'device, os, browser, in_app', day: "(ts AT TIME ZONE 'Asia/Tbilisi')::date" } as const;

/**
 * One row per player and `per`: how it went, the worst of it first. A player counts as `none` where at least one game
 * never showed its 3D (judged game by game: another one that did does not make up for it).
 */
const outcomes = (tx: Tx, ctx: Ctx, days: number, per: keyof typeof PER) => tx`
  SELECT who, ${tx.unsafe(per === 'day' ? 'day' : PER[per])},
         CASE WHEN bool_or(fell) THEN 'dropped' WHEN bool_or(flat) THEN 'flat' WHEN bool_or(NOT drew) THEN 'none' ELSE 'drawn' END AS went
    FROM (SELECT who, game, ${tx.unsafe(per === 'game' ? '' : per === 'day' ? `${PER.day} AS day,` : `${PER.device},`)}
                 bool_or(shown = '2d' AND drew) AS fell, bool_or(shown = '2d') AS flat, bool_or(shown = '3d') AS drew
            FROM (${seen(tx, ctx, days)}) s GROUP BY who, game${tx.unsafe(per === 'game' ? '' : `, ${PER[per]}`)}) g
   GROUP BY who, ${tx.unsafe(per === 'day' ? 'day' : PER[per])}`;

const COUNTS = `count(*)::int AS "Players",
  count(*) FILTER (WHERE went = 'drawn')::int AS "3D",
  count(*) FILTER (WHERE went = 'flat')::int AS "2D from the start",
  count(*) FILTER (WHERE went = 'dropped')::int AS "3D, then 2D",
  count(*) FILTER (WHERE went = 'none')::int AS "3D never came",
  round(100.0 * count(*) FILTER (WHERE went <> 'drawn') / count(*), 1)::float8 AS "Not in 3D, %"`;

/** False before the event store exists (a fresh local database). */
async function stored(tx: Tx): Promise<boolean> {
  const [has] = await tx<{ ok: boolean }[]>`SELECT to_regclass('analytics.events') IS NOT NULL AS ok`;
  return Boolean(has?.ok);
}

export const graphicsTiles: TileDef[] = [
  {
    id: 'graphics-days',
    note: 'Share of that Georgia day\'s players who had at least one game without 3D. Website only.',
    async run(tx, ctx) {
      if (!(await stored(tx))) return [];
      return tx`
        SELECT to_char(day, 'YYYY-MM-DD') AS day,
               round(100.0 * count(*) FILTER (WHERE went = 'flat') / count(*), 1)::float8 AS flat,
               round(100.0 * count(*) FILTER (WHERE went = 'dropped') / count(*), 1)::float8 AS dropped,
               round(100.0 * count(*) FILTER (WHERE went = 'none') / count(*), 1)::float8 AS none
          FROM (${outcomes(tx, ctx, 30, 'day')}) o GROUP BY 1 ORDER BY 1`;
    },
  },
  {
    id: 'graphics-games',
    note: WINDOW,
    async run(tx, ctx) {
      if (!(await stored(tx))) return [];
      return tx`SELECT ${words(tx, 'game', GAME_NAMES)} AS "Game", ${tx.unsafe(COUNTS)} FROM (${outcomes(tx, ctx, 7, 'game')}) o GROUP BY 1 ORDER BY 2 DESC, 1`;
    },
  },
  {
    id: 'graphics-devices',
    note: 'Last 7 days = today and the 6 Georgia days before it. Website only. A player counts once per device and browser, by the worst that happened on it.',
    async run(tx, ctx) {
      if (!(await stored(tx))) return [];
      return tx`
        SELECT coalesce(device, 'Not known') AS "Device", coalesce(os, 'Not known') AS "System",
               coalesce(browser, 'Not known') || coalesce(' inside ' || in_app, '') AS "Browser", ${tx.unsafe(COUNTS)}
          FROM (${outcomes(tx, ctx, 7, 'device')}) o GROUP BY 1, 2, 3 ORDER BY 4 DESC, 1, 2, 3 LIMIT 1000`;
    },
  },
  {
    id: 'graphics-reasons',
    note: WINDOW,
    async run(tx, ctx) {
      if (!(await stored(tx))) return [];
      return tx`
        SELECT ${words(tx, 'reason', REASONS)} || CASE WHEN earlier THEN ' (in an earlier game in the same tab)' ELSE '' END AS "Why 2D",
               coalesce(device, 'Not known') AS "Device", coalesce(os, 'Not known') AS "System",
               coalesce(browser, 'Not known') || coalesce(' inside ' || in_app, '') AS "Browser", coalesce(card, 'hidden') AS "Graphics card",
               string_agg(DISTINCT ${words(tx, 'game', GAME_NAMES)}, ', ') AS "Games", count(DISTINCT who)::int AS "Players"
          FROM (${seen(tx, ctx, 7)}) s WHERE shown = '2d' GROUP BY 1, 2, 3, 4, 5 ORDER BY 7 DESC, 1, 2, 3, 4, 5 LIMIT 1000`;
    },
  },
  {
    id: 'graphics-troubles',
    note: WINDOW,
    async run(tx, ctx) {
      if (!(await stored(tx))) return [];
      return tx`
        SELECT ${words(tx, 'reason', TROUBLES)} AS "What happened", ${words(tx, 'game', GAME_NAMES)} AS "Game",
               count(DISTINCT who) FILTER (WHERE device = 'Mobile')::int AS "Phones", count(DISTINCT who) FILTER (WHERE device IS DISTINCT FROM 'Mobile')::int AS "Others",
               count(DISTINCT who)::int AS "Players"
          FROM (${seen(tx, ctx, 7)}) s
         WHERE reason IN ('slow_load', 'left_early', 'context_lost', 'quality_changed') OR (shown = '2d' AND NOT earlier AND reason IN ('crawl', 'crash', 'context_lost'))
         GROUP BY 1, 2 ORDER BY 5 DESC, 1, 2`;
    },
  },
];
