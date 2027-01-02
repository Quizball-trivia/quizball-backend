import { randomInt, randomUUID } from 'node:crypto';
import { sql } from '../../db/index.js';
import { boardId } from '../football-grid/football-grid-board-id.js';
import { countryDailySwitches } from '../daily/daily.countries.settings.js';
import { gridDailyCalendar, releaseDay } from '../grid-daily/grid-daily.days.js';
import { GRID_DAILY_GAME } from '../grid-daily/grid-daily.repo.js';
import { takeOutCountryDay } from './harness.days.out.js';
import { assertSeesAll, boardsLeft, cluesOf, countriesOn, DEALABLE, earlierTransactionsEnded, GRID_DAILY, gridAhead, gridMinScore, lockGrid, MAX_PASSES, NOT_OFF, policy, roomOf, sayBadBoards, type ShownClues, variedEnough } from './harness.days.grid.js';

// The daily Tic Tac Toe of a country (daily_country_days), for the countries that are switched on: tomorrow and the days after it,
// one board of the country each, in the same steps as the world's days (harness.days.grid.ts): reserved, checked against live
// matches, published. While a switch is off nothing is written. A day without a board is the world's day: also when every board left asks too much
// of what the days around it ask (variedEnough).

type Db = typeof sql;
/** A board fewer than this many people met online comes first: whoever met it gets the world's board that day. */
const HARDLY_MET = 20;
/** More than any country has. */
const MOST_BOARDS = 2_000;
/** How far back a country's days are looked at, so that a new one does not repeat them. */
const SHOWN_BACK = 31;
const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/**
 * Days whose board turned out wrong after it was stored: somebody switched it off, or the answers of today no longer fill its squares.
 * One that has opened is taken out, and one that has not gets another board below. Not checked yet by the answers in use says nothing.
 */
async function dropWrong(): Promise<number> {
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SET LOCAL statement_timeout = '30s'`;
    await lockGrid(tx, '5s');
    if ((await policy(tx, 'days.grid-daily.store', true)) !== true) return 0;
    const wrong = await tx<Array<{ market: string; day: string; off: boolean }>>`
      SELECT * FROM (
        SELECT d.market, d.day::text AS day, NOT (${NOT_OFF(tx)}) AS off, EXISTS (
                 SELECT 1 FROM football_grid_board_certifications c JOIN football_grid_judge_versions v ON v.id = c.judge_version_id AND v.status = 'active'
                  WHERE c.board_id = b.id AND (c.status <> 'certified' OR c.metrics->>'dealable' = 'false')) AS unfilled
          FROM daily_country_days d JOIN football_grid_boards b ON b.id = ${boardId(tx, tx`d.content->>'boardId'`)}
         WHERE d.game = ${GRID_DAILY_GAME} AND d.out_at IS NULL AND NOT jsonb_exists(d.content, 'reserved')) x
       WHERE x.off OR x.unfilled ORDER BY x.day, x.market`;
    for (const { market, day, off } of wrong) await takeOutCountryDay(tx, { game: GRID_DAILY_GAME, market, day }, off ? 'Its board was switched off.' : 'The answers in use now do not fill every square of its board.');
    return wrong.length;
  }) as Promise<number>;
}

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
      const room = (await roomOf(tx, [theme])).get(theme) ?? 0;
      if (room === 0) continue;
      const left = await boardsLeft(tx, { theme, minScore, limit: MOST_BOARDS, dealable: true, easiest: true });
      const had = await tx<Array<{ day: string; id: string }>>`
        SELECT day::text AS day, content->>'boardId' AS id FROM daily_country_days WHERE game = ${GRID_DAILY_GAME} AND market = ${market} AND out_at IS NULL AND day > ${addDays(today, -SHOWN_BACK)}::date
           AND NOT (day <= ${today}::date AND jsonb_exists(content, 'reserved'))`;
      const clues = await cluesOf(tx, [...left.map((b) => b.id), ...had.map((h) => h.id)]);
      const shown: ShownClues[] = had.map((h) => ({ day: h.day, clues: clues.get(h.id) ?? [] }));
      // The days that stay the world's are asked about again every round: then it ends here, before anybody is counted.
      const all = left.map((b) => ({ ...b, clues: clues.get(b.id) ?? [] }));
      if (!missing.some((day) => all.some((b) => variedEnough(day, b.clues, shown)))) continue;
      const met = new Map((await tx<Array<{ checksum: string; people: number }>>`
        SELECT b.canonical_checksum AS checksum, count(DISTINCT e.user_id)::int AS people FROM football_grid_boards b JOIN football_grid_board_exposures e ON e.board_id = b.id
         WHERE b.canonical_checksum = ANY(${tx.array(left.map((b) => b.checksum))}::text[]) GROUP BY 1`).map((r) => [r.checksum, r.people]));
      const known = (b: { checksum: string }) => (met.get(b.checksum) ?? 0) > HARDLY_MET;
      const pools = [all.filter((b) => !known(b)), all.filter(known)];
      // The nearest days first: when the boards run short, it is the far days that wait.
      let places = room;
      for (const day of missing) {
        if (places === 0) break;
        // The best board that goes there, so that a country begins with its best ones.
        let board: (typeof all)[number] | undefined;
        for (const pool of pools) {
          board = pool.find((b) => variedEnough(day, b.clues, shown));
          if (board) { pool.splice(pool.indexOf(board), 1); break; }
        }
        if (!board) continue;
        shown.push({ day, clues: board.clues });
        places -= 1;
        reserved += (await tx`
          INSERT INTO daily_country_days (game, market, day, number, content_version, content)
          VALUES (${GRID_DAILY_GAME}, ${market}, ${day}::date, ${gridDailyCalendar.dayNumber(day)}, ${randomInt(1, 2 ** 32)}, ${tx.json({ boardId: board.id, checksum: board.checksum, reserved: token })})
          ON CONFLICT DO NOTHING`).count;
      }
    }
    return reserved;
  }) as Promise<number>;
}

/** Of a day `d`: it has begun by now, whenever this transaction did. */
const OPENED = (tx: Db) => tx`(d.day <= (clock_timestamp() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date)`;
/** Of a day `d`: nobody has switched its board off, and the answers in use fill it. */
const PLAYABLE = (tx: Db) => tx`EXISTS (SELECT 1 FROM football_grid_boards b WHERE b.id = ${boardId(tx, tx`d.content->>'boardId'`)} AND ${NOT_OFF(tx)} AND ${DEALABLE(tx)})`;

/** Publishes the reserved days no live match stands on and drops the others. */
async function settle(token: string, now: Date): Promise<{ published: Array<{ market: string; day: string }>; dropped: number; waiting: boolean }> {
  const taken = await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await lockGrid(tx, '30s');
    // Left by a run that died, and their day has begun with the world's board.
    await tx`DELETE FROM daily_country_days d WHERE game = ${GRID_DAILY_GAME} AND jsonb_exists(content, 'reserved') AND (day <= ${releaseDay(now)}::date OR ${OPENED(tx)})`;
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
    // Switched off during the wait, or the world's day went, or somebody switched the board off since it was reserved: nobody was shown
    // these, and their boards go back to online play. One whose day began meanwhile is the world's.
    const dropped = await tx`
      DELETE FROM daily_country_days d WHERE d.game = ${GRID_DAILY_GAME} AND d.content->>'reserved' = ${token}
         AND (d.market <> ALL(${tx.array(on)}::text[]) OR ${OPENED(tx)}
           OR NOT ${PLAYABLE(tx)}
           OR NOT EXISTS (SELECT 1 FROM grid_daily_days w WHERE w.day = d.day AND NOT jsonb_exists(w.board, 'reserved')) OR EXISTS (
           SELECT 1 FROM football_grid_matches m JOIN football_grid_boards mb ON mb.id = m.board_id WHERE m.phase <> 'terminal' AND mb.canonical_checksum = d.content->>'checksum'))`;
    // Asked again by the very statement that publishes: whoever switches a board off takes no lock of this, and can do it between the two.
    const published = await tx<Array<{ market: string; day: string }>>`
      UPDATE daily_country_days d SET content = content - 'reserved' WHERE d.game = ${GRID_DAILY_GAME} AND d.content->>'reserved' = ${token} AND NOT ${OPENED(tx)} AND ${PLAYABLE(tx)}
      RETURNING market, day::text AS day`;
    const late = await tx`DELETE FROM daily_country_days WHERE game = ${GRID_DAILY_GAME} AND content->>'reserved' = ${token}`;
    return { published: [...published], dropped: dropped.count + late.count, waiting: false };
  }) as Promise<{ published: Array<{ market: string; day: string }>; dropped: number; waiting: boolean }>;
}

/** Adds the missing days of the countries. Returns how many each got. A stored day is changed only when its board turned out wrong. */
export async function buildCountryGridDays(by: string, now: Date = new Date()): Promise<Record<string, number>> {
  const switches = await countryDailySwitches.get();
  if (!switches.games.has(GRID_DAILY_GAME) || switches.markets.size === 0) {
    // Nothing is made. Only what a run that died had reserved goes back to online play. (Unreadable: the next round looks again.)
    const [left] = await sql`SELECT 1 FROM daily_country_days WHERE game = ${GRID_DAILY_GAME} AND jsonb_exists(content, 'reserved') LIMIT 1`.catch(() => []);
    if (left) await settle(randomUUID(), now);
    return {};
  }
  await sayBadBoards();
  await dropWrong();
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
