import { sql, withStatementTimeout } from '../../db/index.js';
import { GRID_DAILY_GAME } from '../grid-daily/grid-daily.repo.js';
import { releaseDay } from '../grid-daily/grid-daily.days.js';
import { boardsLeft, cluesOf, countriesOn, gridMinScore, policy, roomOf, variedEnough, type ShownClues } from './harness.days.grid.js';
import { COUNTRY_META } from './harness.local-desk.pure.js';

// The refill of the countries' own Tic Tac Toe boards, beside that of their careers and line-ups (harness.refill.ts). Once a day it
// is counted how long each country's boards last, with the very rules the days are drawn by; a country that falls under
// `local-content.floor` days gets an order. A maker without AI on the football database's server makes the boards and publishes them
// as one set (scripts/football-grid-country-boards.ts); the next morning's update of the answers checks every one of them before
// anybody can be dealt it. `local-content.boards.on` is the switch of the orders.

type Db = typeof sql;
export const BOARDS_KEY = 'local-content.boards.on';
const DONE_ON = 'local-content.boards.day';
/** Georgia time: after the morning's update of the answers, and never in the evening. */
const FROM_HOUR = 11, TO_HOUR = 18;
const READ_MS = 15_000;
/** So far ahead it is looked at most. */
const FAR = 60;
const MONTH = 30;
const MOST_BOARDS = 2_000;
const SHOWN_BACK = 31;
/** After a set came in, and after one could not be made; and when nobody has come for an order, how long until the next. */
const REST = { made: 14, nothing: 30, expired: 7 } as const;
const OPEN_HOURS = 72;
const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** Pure. The longest run of days from the first on in which at least every second one has a board of the country: between them the world's stands. */
export function lastsFor(own: readonly boolean[]): number {
  let had = 0, lasts = 0;
  for (const [i, yes] of own.entries()) { if (yes) had += 1; if (had * 2 >= i + 1) lasts = i + 1; }
  return lasts;
}

export interface CountryStock {
  market: string;
  /** Boards that can still become a day, the best first, and how many of them may. */
  left: Array<{ clues: string[] }>;
  room: number;
  /** The days that have one already, the last month's among them. */
  shown: ShownClues[];
  /** Days that were taken out: nobody gets a board there. */
  closed: ReadonlySet<string>;
}
/** The next days drawn on paper, as harness.days.grid.countries.ts draws them. It lets the server breathe between two days. */
export async function drawOnPaper({ left, room, shown, closed }: Omit<CountryStock, 'market'>, today: string, far = FAR): Promise<boolean[]> {
  const pool = [...left], days = [...shown];
  let places = room;
  const own: boolean[] = [];
  for (let i = 1; i <= far; i += 1) {
    const day = addDays(today, i);
    if (days.some((d) => d.day === day)) { own.push(true); continue; }
    const at = places > 0 && !closed.has(day) ? pool.findIndex((b) => variedEnough(day, b.clues, days)) : -1;
    own.push(at >= 0);
    if (at >= 0) { days.push({ day, clues: pool[at]!.clues }); pool.splice(at, 1); places -= 1; }
    await new Promise((next) => { setImmediate(next); });
  }
  return own;
}

export interface CountryLine { market: string; theme: string; days: number; own: number }
/** Pure. Whom to order for: the emptiest under the floor that is not resting. One a day: the nightly update checks each set. */
export const pickCountry = (lines: readonly CountryLine[], floor: number, resting: ReadonlySet<string>): CountryLine | undefined =>
  lines.filter((l) => l.days < floor && !resting.has(l.market)).sort((a, b) => a.days - b.days || a.own - b.own || (a.market < b.market ? -1 : 1))[0];

export const boardsOn = async (db: Db = sql, lock = false): Promise<boolean> => (await db`SELECT 1 FROM harness.policies WHERE key = ${BOARDS_KEY} AND value = 'true'::jsonb ${lock ? db`FOR SHARE` : db``}`).length > 0;
const nameOf = (market: string) => COUNTRY_META[market]?.name ?? market.toUpperCase();
const say = (db: Db, level: 'info' | 'warn', message: string) => db`INSERT INTO harness.events (type, level, message) VALUES ('local_refill', ${level}, ${message.slice(0, 1000)})`;

async function stockOf(tx: Db, market: string, theme: string, today: string, minScore: number): Promise<CountryStock> {
  const room = (await roomOf(tx, [theme])).get(theme) ?? 0;
  const left = room > 0 ? await boardsLeft(tx, { theme, minScore, limit: MOST_BOARDS, dealable: true, easiest: true }) : [];
  const stored = await tx<Array<{ day: string; id: string; out: boolean }>>`
    SELECT day::text AS day, content->>'boardId' AS id, out_at IS NOT NULL AS out FROM daily_country_days WHERE game = ${GRID_DAILY_GAME} AND market = ${market} AND day > ${addDays(today, -SHOWN_BACK)}::date`;
  const standing = stored.filter((s) => !s.out);
  const clues = await cluesOf(tx, [...left.map((b) => b.id), ...standing.map((s) => s.id)]);
  return { market, room, left: left.map((b) => ({ clues: clues.get(b.id) ?? [] })), shown: standing.map((s) => ({ day: s.day, clues: clues.get(s.id) ?? [] })), closed: new Set(stored.filter((s) => s.out).map((s) => s.day)) };
}

export interface BoardsShown {
  market: string;
  /** Null: switched off, or not counted yet. `own`: of the next 30 days. `low`: under the alarm. */
  days: number | null; own: number | null; low: boolean; countedAt: string | null;
  /** The last order, and until when no other one follows. */
  state: 'open' | 'made' | 'nothing' | 'expired' | null; boards: number | null; reason: string; orderedAt: string | null; until: string | null;
}

export const countryBoards = {
  /** Once a day, on one server: whoever writes the day first has it. Null: not now. */
  async runDue(now = new Date()): Promise<{ lines: CountryLine[]; ordered: string | null } | null> {
    const local = new Date(now.getTime() + 4 * 3_600_000);
    if (local.getUTCHours() < FROM_HOUR || local.getUTCHours() >= TO_HOUR) return null;
    const mine = await sql`
      INSERT INTO harness.policies (key, value, note) VALUES (${DONE_ON}, ${sql.json(local.toISOString().slice(0, 10))}, 'Written by HQ itself: the last day the countries’ Tic Tac Toe boards were counted')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now() WHERE harness.policies.value <> EXCLUDED.value RETURNING key`;
    if (mine.length === 0) return null;
    const today = releaseDay(now);
    const { countries, minScore } = await withStatementTimeout(async (t) => {
      const tx = t as unknown as Db;
      return { countries: await countriesOn(tx, false), minScore: gridMinScore(await policy(tx, 'days.grid-daily.min-score', false)) };
    }, READ_MS);
    const lines: CountryLine[] = [];
    for (const { market, theme } of countries) {
      const stock = await withStatementTimeout((tx) => stockOf(tx as unknown as Db, market, theme, today, minScore), READ_MS);
      const own = await drawOnPaper(stock, today);
      lines.push({ market, theme, days: lastsFor(own), own: own.slice(0, MONTH).filter(Boolean).length });
    }
    const ordered = await withStatementTimeout(async (t) => {
      const tx = t as unknown as Db;
      await tx`DELETE FROM harness.country_board_days WHERE market <> ALL(${tx.array(lines.map((l) => l.market))}::text[])`;
      for (const l of lines) await tx`INSERT INTO harness.country_board_days (market, days_left, own_days) VALUES (${l.market}, ${l.days}, ${l.own}) ON CONFLICT (market) DO UPDATE SET days_left = EXCLUDED.days_left, own_days = EXCLUDED.own_days, counted_at = now()`;
      // An order nobody came for ends, said out loud: an open one holds the country back.
      const late = await tx<Array<{ market: string }>>`
        UPDATE harness.country_board_orders SET state = 'expired', closed_at = ${now}, reason = ${`Nobody came for it in ${OPEN_HOURS} hours`} WHERE state = 'open' AND created_at < ${now}::timestamptz - make_interval(hours => ${OPEN_HOURS}) RETURNING market`;
      if (late.length) await say(tx, 'warn', `New Tic Tac Toe boards for ${late.map((l) => nameOf(l.market)).join(', ')} were ordered and nobody made them in ${OPEN_HOURS} hours. Does the maker on the football database’s server run?`);
      if (!(await boardsOn(tx, true))) return null;
      const resting = new Set((await tx<Array<{ market: string }>>`
        SELECT o.market FROM harness.country_board_orders o
         WHERE o.state = 'open'
            OR (o.state = 'made' AND o.closed_at > ${now}::timestamptz - make_interval(days => ${REST.made}))
            OR (o.state = 'nothing' AND o.closed_at > ${now}::timestamptz - make_interval(days => ${REST.nothing}))
            OR (o.state = 'expired' AND o.closed_at > ${now}::timestamptz - make_interval(days => ${REST.expired}))
            -- A set the answers in use have not looked at yet: until they have, more boards would only pile up.
            OR (o.state = 'made' AND EXISTS (SELECT 1 FROM football_grid_content_releases r JOIN football_grid_boards b ON b.release_id = r.id WHERE r.version = o.release_version AND r.status = 'published'
                  AND NOT EXISTS (SELECT 1 FROM football_grid_board_certifications c JOIN football_grid_judge_versions v ON v.id = c.judge_version_id AND v.status = 'active' WHERE c.board_id = b.id)))`).map((r) => r.market));
      const floor = await policy(tx, 'local-content.floor', false);
      const next = pickCountry(lines, typeof floor === 'number' && floor > 0 ? Math.min(Math.floor(floor), FAR) : MONTH, resting);
      if (!next) return null;
      await tx`INSERT INTO harness.country_board_orders (market, theme, days_left) VALUES (${next.market}, ${next.theme}, ${next.days})`;
      return next.market;
    }, READ_MS);
    return { lines, ordered };
  },

  /** For the page: how long each country's boards last, and what became of its last order. */
  async shown(db: Db = sql): Promise<{ on: boolean; lines: BoardsShown[] }> {
    const rows = await db<Array<{ market: string; days: number | null; own: number | null; counted: Date | null; state: BoardsShown['state']; boards: number | null; reason: string | null; ordered: Date | null; until: Date | null }>>`
      SELECT coalesce(d.market, o.market) AS market, d.days_left AS days, d.own_days AS own, d.counted_at AS counted, o.state, o.boards, o.reason, o.created_at AS ordered,
             o.closed_at + make_interval(days => CASE o.state WHEN 'made' THEN ${REST.made}::int WHEN 'nothing' THEN ${REST.nothing}::int ELSE ${REST.expired}::int END) AS until
        FROM harness.country_board_days d FULL JOIN (SELECT DISTINCT ON (market) * FROM harness.country_board_orders ORDER BY market, created_at DESC) o ON o.market = d.market ORDER BY 1`;
    const alarm = await policy(db, 'local-content.alarm', false);
    return { on: await boardsOn(db), lines: rows.map(({ counted, ordered, until, reason, ...r }) => ({ ...r, reason: reason ?? '', low: r.days !== null && r.days < (typeof alarm === 'number' ? alarm : 10), until: until?.toISOString() ?? null, countedAt: counted?.toISOString() ?? null, orderedAt: ordered?.toISOString() ?? null })) };
  },
};
