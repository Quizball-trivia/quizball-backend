import { sql } from '../../db/index.js';
import { HARD_EVERY, homeStockOf } from '../daily-challenges/home-items.js';
import { countryDailySwitches } from '../daily/daily.countries.settings.js';
import { homeChecks, type HomeChecksLine } from './harness.home-checks.js';
import { HOME_GAMES, type HomeGame } from './harness.home-checks.rules.js';

// How long the local content of each game and country lasts without a repeat, and what is missing up to the floor.
// It only counts; nothing is ordered here.

const KEYS = { floor: 'local-content.floor', alarm: 'local-content.alarm', countries: 'local-content.countries' } as const;
const MOST_DAYS = 120;
const DEFAULTS = { floor: 30, alarm: 10 };
/** What HQ would give a game that has no places set yet, so that its stock can be seen before anybody turns it on. */
const PLACES_BEFORE = 1;

/** Games whose whole day can be a country's. */
const DAY_NAMES: Record<string, string> = { 'grid-daily': 'Daily Tic Tac Toe', 'shared-player': 'Played for Both', tenable: 'Top 10, once a week', 'football-race': 'Horserace, once a week' };
/** Of these a country has one day a week: a stored day lasts seven. */
const WEEKLY: ReadonlySet<string> = new Set(['tenable', 'football-race']);

/** red: somebody has to order more. yellow: short, but nothing to order yet. grey: not switched on. */
export type Light = 'green' | 'yellow' | 'red' | 'grey';
export interface HomeStockLine {
  game: string; name: string; market: string;
  /** 'place': so many of a member's set. 'day': the whole day is the country's. */
  share: 'place' | 'day';
  places: number;
  /** Whether a player gets it now: the switch of all, of the game or its places, and of the country. */
  on: boolean;
  /** Days without a repeat with what passed every check, and with what failed none so far. */
  days: number; daysIfOpenPass: number;
  ready: number; open: number; /** Items with a failed check. */ failed: number;
  light: Light;
  /** What is missing up to the floor, counting only what is ready: at most a third of it may be hard. */
  missing: { items: number; soft: number };
  /** What is still missing up to the floor even if every open check passes (accounts for places > 1). */
  missingIfOpenPass: { items: number; soft: number };
}

/** Pure. Of the next `ahead` days, how many have a home item when none may come twice in them: the rule that gives them out. */
export function daysOf(soft: number, hard: number, places: number, from: string, ahead: number): number {
  const stock = [...Array.from({ length: soft }, (_, i) => ({ id: `s${i}`, difficulty: 'easy' })), ...Array.from({ length: hard }, (_, i) => ({ id: `h${i}`, difficulty: 'hard' }))];
  const start = Date.parse(`${from}T00:00:00Z`);
  return Array.from({ length: ahead }, (_, i) => new Date(start + i * 86_400_000).toISOString().slice(0, 10)).filter((day) => homeStockOf(stock, places, day, ahead).length > 0).length;
}

/** Pure. */
export const lightOf = (l: { on: boolean; days: number; daysIfOpenPass: number }, floor: number, alarm: number): Light => (!l.on ? 'grey' : l.daysIfOpenPass < alarm ? 'red' : l.days < floor ? 'yellow' : 'green');

/** Pure. How many items `floor` days need beyond these, and how many of them may not be hard. */
export function missingFor(soft: number, hard: number, places: number, floor: number): { items: number; soft: number } {
  const need = floor * places;
  const hardUsed = Math.min(hard, Math.floor(floor / HARD_EVERY) * places);
  const items = Math.max(0, need - soft - hardUsed);
  return { items, soft: Math.max(0, items - Math.max(0, Math.floor(floor / HARD_EVERY) * places - hardUsed)) };
}

async function limits(): Promise<{ floor: number; alarm: number; countries: string[] }> {
  const rows = await sql<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key = ANY(${sql.array(Object.values(KEYS))}::text[])`;
  const of = (key: string, otherwise: number) => { const v = rows.find((r) => r.key === key)?.value; return typeof v === 'number' && v > 0 && v <= MOST_DAYS ? Math.floor(v) : otherwise; };
  const countries = rows.find((r) => r.key === KEYS.countries)?.value;
  return { floor: of(KEYS.floor, DEFAULTS.floor), alarm: of(KEYS.alarm, DEFAULTS.alarm), countries: Array.isArray(countries) ? countries.filter((c): c is string => typeof c === 'string') : [] };
}

/** Whole days of a country: consecutive ones starting from tomorrow (tomorrow missing = 0 consecutive days). */
async function wholeDays(today: string): Promise<Array<{ game: string; market: string; days: number; stored: number }>> {
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const rows = await sql<Array<{ game: string; market: string; day: string }>>`
    SELECT game, market, day::text AS day FROM daily_country_days WHERE out_at IS NULL AND NOT content ? 'reserved' AND day >= ${tomorrow}::date ORDER BY game, market, day`;
  const by = new Map<string, { game: string; market: string; days: number; stored: number }>();
  for (const { game, market, day } of rows) {
    const line = by.get(`${game}|${market}`) ?? { game, market, days: 0, stored: 0 };
    by.set(`${game}|${market}`, line);
    line.stored += 1;
    if (day === new Date(Date.parse(`${tomorrow}T00:00:00Z`) + line.days * 86_400_000).toISOString().slice(0, 10)) line.days += 1;
  }
  return [...by.values()];
}

/** Every game and country that is wanted: those with anything stored, and every country of the list in HQ. With the check table behind it. */
export async function homeStock(today: string): Promise<{ floor: number; alarm: number; lines: HomeStockLine[]; checks: HomeChecksLine[] }> {
  const [{ floor, alarm, countries }, switches, table, whole] = await Promise.all([limits(), countryDailySwitches.get(), homeChecks.table(), wholeDays(today)]);
  const has = new Map(table.map((l) => [`${l.game}|${l.market}`, l]));
  const wanted = new Set([...has.keys(), ...(Object.keys(HOME_GAMES) as HomeGame[]).flatMap((g) => countries.map((m) => `${g}|${m}`))]);
  const drawn = [...wanted].map((key): HomeStockLine => {
    const [game, market] = key.split('|') as [string, string];
    const l: Pick<HomeChecksLine, 'items' | 'ready' | 'open' | 'readySoft' | 'openSoft'> = has.get(key) ?? { items: 0, ready: 0, open: 0, readySoft: 0, openSoft: 0 };
    const set = switches.places.get(game) ?? 0;
    const places = set || PLACES_BEFORE;
    const days = daysOf(l.readySoft, l.ready - l.readySoft, places, today, floor);
    const on = set > 0 && switches.markets.has(market);
    const daysIfOpenPass = daysOf(l.readySoft + l.openSoft, l.ready + l.open - l.readySoft - l.openSoft, places, today, floor);
    return {
      game, name: HOME_GAMES[game as HomeGame].name, market, share: 'place', places, on, days, daysIfOpenPass,
      ready: l.ready, open: l.open, failed: l.items - l.ready - l.open, light: lightOf({ on, days, daysIfOpenPass }, floor, alarm),
      missing: missingFor(l.readySoft, l.ready - l.readySoft, places, floor),
      missingIfOpenPass: missingFor(l.readySoft + l.openSoft, l.ready + l.open - l.readySoft - l.openSoft, places, floor),
    };
  });
  const seen = new Set(whole.map((w) => `${w.game}|${w.market}`));
  const wholeGames = new Set(['grid-daily', ...switches.games, ...whole.map((w) => w.game)].filter((g) => Object.hasOwn(DAY_NAMES, g)));
  for (const game of wholeGames) for (const market of countries) if (!seen.has(`${game}|${market}`)) whole.push({ game, market, days: 0, stored: 0 });
  const days = whole.map((w): HomeStockLine => {
    const lasts = WEEKLY.has(w.game) ? 7 : 1;
    const n = Math.min(floor, lasts > 1 ? w.stored * lasts : w.days);
    const on = switches.games.has(w.game) && switches.markets.has(w.market);
    const missingDays = { items: Math.ceil(Math.max(0, floor - n) / lasts), soft: 0 };
    return {
      game: w.game, name: DAY_NAMES[w.game] ?? w.game, market: w.market, share: 'day', places: 1, on, days: n, daysIfOpenPass: n,
      ready: w.stored, open: 0, failed: 0, light: lightOf({ on, days: n, daysIfOpenPass: n }, floor, alarm),
      missing: missingDays, missingIfOpenPass: missingDays,
    };
  });
  return { floor, alarm, lines: [...days, ...drawn].sort((a, b) => a.game.localeCompare(b.game) || a.market.localeCompare(b.market)), checks: table };
}
