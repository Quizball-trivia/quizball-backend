import { randomInt, randomUUID } from 'node:crypto';
import { sql } from '../../db/index.js';
import { countryDailySwitches } from '../daily/daily.countries.settings.js';
import { gridDailyCalendar, releaseDay } from '../grid-daily/grid-daily.days.js';
import { GRID_DAILY_GAME } from '../grid-daily/grid-daily.repo.js';
import { assertSeesAll, boardsLeft, DEALABLE, earlierTransactionsEnded, GRID_DAILY, gridAhead, gridMinScore, lockGrid, MAX_PASSES, NOT_OFF, policy } from './harness.days.grid.js';
import { PLACES } from './harness.wishes.days.js';

// The daily Tic Tac Toe of a country (daily_country_days), for the countries that are switched on: tomorrow and the days after it,
// one board of the country each, in the same steps as the world's days (harness.days.grid.ts): reserved, checked against live
// matches, published. While a switch is off nothing is written. A day without a board is the world's day.

type Db = typeof sql;
/** Of a country's boards at most so many become days: the rest stays for its players online. */
const DAYS_SHARE = 2 / 3;
/** A board fewer than this many people met online comes first: whoever met it gets the world's board that day. */
const HARDLY_MET = 20;
const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** The countries whose daily is switched on and that have boards of their own. The switches are held to the end of the transaction. */
async function countriesOn(tx: Db): Promise<Array<{ market: string; theme: string }>> {
  const rows = await tx<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key IN ('local-content.on', ${`local-content.game.${GRID_DAILY_GAME}.on`}) OR key LIKE 'local-content.market.%.on' ORDER BY key FOR SHARE`;
  const on = new Set(rows.filter((r) => r.value === true).map((r) => r.key));
  if (!on.has('local-content.on') || !on.has(`local-content.game.${GRID_DAILY_GAME}.on`)) return [];
  return Object.entries(PLACES).flatMap(([market, { boards }]) => (boards && on.has(`local-content.market.${market}.on`) ? [{ market, theme: boards }] : []));
}

/** Pure: how many more days a country gets out of `all` its boards, `used` of which were a day already. */
export const daysOfBoards = (all: number, used: number): number => Math.max(0, Math.floor(all * DAYS_SHARE) - used);

async function reserve(token: string, now: Date): Promise<number> {
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SET LOCAL statement_timeout = '30s'`;
    await lockGrid(tx, '5s');
    if ((await policy(tx, 'days.grid-daily.store', true)) !== true) return 0;
    const countries = await countriesOn(tx);
    if (countries.length === 0) return 0;
    const ahead = gridAhead(await policy(tx, 'days.grid-daily.ahead', true));
    const minScore = gridMinScore(await policy(tx, 'days.grid-daily.min-score', true));
    const today = releaseDay(now);
    const stored = new Set((await tx<Array<{ key: string }>>`SELECT market || day::text AS key FROM daily_country_days WHERE game = ${GRID_DAILY_GAME} AND day > ${today}::date`).map((r) => r.key));
    // Only beside a day everybody has: who does not get the country's board has that one.
    const world = (await tx<Array<{ day: string }>>`SELECT day::text AS day FROM grid_daily_days WHERE day > ${today}::date AND day <= ${addDays(today, ahead)}::date AND NOT jsonb_exists(board, 'reserved') ORDER BY day`).map((r) => r.day);
    let reserved = 0;
    for (const { market, theme } of countries) {
      // Never today: somebody may have begun the world's.
      const missing = world.filter((day) => !stored.has(market + day));
      if (missing.length === 0) continue;
      const [count] = await tx<[{ all: number; used: number }]>`
        SELECT count(DISTINCT b.canonical_checksum)::int AS all, count(DISTINCT b.canonical_checksum) FILTER (WHERE EXISTS (SELECT 1 FROM grid_daily_boards g WHERE g.checksum = b.canonical_checksum))::int AS used
          FROM football_grid_boards b JOIN football_grid_content_releases r ON r.id = b.release_id AND r.status = 'published' WHERE b.theme = ${theme} AND ${DEALABLE(tx)} AND ${NOT_OFF(tx)}`;
      const room = daysOfBoards(count.all, count.used);
      if (room === 0) continue;
      const left = await boardsLeft(tx, { theme, minScore, limit: count.all, dealable: true });
      const met = new Map((await tx<Array<{ checksum: string; people: number }>>`
        SELECT b.canonical_checksum AS checksum, count(DISTINCT e.user_id)::int AS people FROM football_grid_boards b JOIN football_grid_board_exposures e ON e.board_id = b.id
         WHERE b.canonical_checksum = ANY(${tx.array(left.map((b) => b.checksum))}::text[]) GROUP BY 1`).map((r) => [r.checksum, r.people]));
      const known = (b: { checksum: string }) => (met.get(b.checksum) ?? 0) > HARDLY_MET;
      const boards = [...left.filter((b) => !known(b)), ...left.filter(known)].slice(0, room);
      // The nearest days first: when the boards run short, it is the far days that wait.
      for (const [i, day] of missing.slice(0, boards.length).entries()) {
        reserved += (await tx`
          INSERT INTO daily_country_days (game, market, day, number, content_version, content)
          VALUES (${GRID_DAILY_GAME}, ${market}, ${day}::date, ${gridDailyCalendar.dayNumber(day)}, ${randomInt(1, 2 ** 32)}, ${tx.json({ boardId: boards[i]!.id, checksum: boards[i]!.checksum, reserved: token })})
          ON CONFLICT DO NOTHING`).count;
      }
    }
    return reserved;
  }) as Promise<number>;
}

/** Publishes the reserved days no live match stands on and drops the others. */
async function settle(token: string, now: Date): Promise<{ published: Array<{ market: string; day: string }>; dropped: number; waiting: boolean }> {
  const taken = await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await lockGrid(tx, '30s');
    // Left by a run that died, and their day has begun with the world's board.
    await tx`DELETE FROM daily_country_days WHERE game = ${GRID_DAILY_GAME} AND jsonb_exists(content, 'reserved') AND day <= ${releaseDay(now)}::date`;
    return (await tx`UPDATE daily_country_days SET content = jsonb_set(content, '{reserved}', to_jsonb(${token}::text)) WHERE game = ${GRID_DAILY_GAME} AND jsonb_exists(content, 'reserved')`).count;
  }) as number;
  if (taken === 0) return { published: [], dropped: 0, waiting: false };
  const [clock] = await sql<Array<{ since: string }>>`SELECT clock_timestamp()::text AS since`;
  if (!(await earlierTransactionsEnded(clock!.since))) return { published: [], dropped: 0, waiting: true };
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await lockGrid(tx, '30s');
    await tx`SET LOCAL lock_timeout = '5s'`;
    const on = (await policy(tx, 'days.grid-daily.store', true)) === true ? (await countriesOn(tx)).map((c) => c.market) : [];
    // Switched off during the wait, or the world's day went: nobody was shown these, and their boards go back to online play.
    const dropped = await tx`
      DELETE FROM daily_country_days d WHERE d.game = ${GRID_DAILY_GAME} AND d.content->>'reserved' = ${token}
         AND (d.market <> ALL(${tx.array(on)}::text[]) OR NOT EXISTS (SELECT 1 FROM grid_daily_days w WHERE w.day = d.day AND NOT jsonb_exists(w.board, 'reserved')) OR EXISTS (
           SELECT 1 FROM football_grid_matches m JOIN football_grid_boards mb ON mb.id = m.board_id WHERE m.phase <> 'terminal' AND mb.canonical_checksum = d.content->>'checksum'))`;
    const published = await tx<Array<{ market: string; day: string }>>`
      UPDATE daily_country_days SET content = content - 'reserved' WHERE game = ${GRID_DAILY_GAME} AND content->>'reserved' = ${token} RETURNING market, day::text AS day`;
    return { published: [...published], dropped: dropped.count, waiting: false };
  }) as Promise<{ published: Array<{ market: string; day: string }>; dropped: number; waiting: boolean }>;
}

/** Adds the missing days of the countries. Returns how many each got. A stored day is never changed. */
export async function buildCountryGridDays(by: string, now: Date = new Date()): Promise<Record<string, number>> {
  // Nothing switched on: not even a look at the days.
  const switches = await countryDailySwitches.get();
  if (!switches.games.has(GRID_DAILY_GAME) || switches.markets.size === 0) return {};
  await assertSeesAll();
  const token = randomUUID();
  const got: Record<string, number> = {};
  let waiting = false;
  for (let pass = 1; pass <= MAX_PASSES; pass += 1) {
    await reserve(token, now);
    const settled = await settle(token, now);
    for (const { market } of settled.published) got[market] = (got[market] ?? 0) + 1;
    waiting = settled.waiting;
    if (waiting || settled.dropped === 0) break;
  }
  const countries = Object.entries(got).map(([market, n]) => `${market.toUpperCase()} ${n}`);
  if (countries.length > 0 || waiting) {
    const message = `${GRID_DAILY.label}, countries: ${countries.length ? `days added: ${countries.join(', ')}` : 'no day added'}${waiting ? '; picked boards are held back until older database work ends' : ''}, asked by ${by}`;
    await sql`INSERT INTO harness.events (type, level, message) VALUES ('day_build', ${waiting ? 'warn' : 'info'}, ${message.slice(0, 1000)})`;
  }
  return got;
}
