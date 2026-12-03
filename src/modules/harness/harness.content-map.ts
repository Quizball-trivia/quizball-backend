import { sql } from '../../db/index.js';
import { NotFoundError } from '../../core/errors.js';
import { releaseDay } from '../buscaminas/buscaminas.days.js';
import { ttlCache } from '../hq/hq.cache.js';
import { SHOW_PACK_SLUGS } from '../weekend-league/show-packs/show-pack.js';
import { GAMES, type GameGroup, type GameState } from './harness.games.js';
import { DAILY_GAMES, dailyRunway, type RunwayRow } from './harness.runway.js';

// The content map (HQ → Content, the front page): every game on the site, what content it runs on, who makes that
// content, and for the games with a calendar what is stored for each of the next days. Opening a day says what
// players get on it.
//
// The goal the page tracks: every game's content is made in HQ by agents. `madeIn` says which already are ('hq')
// and which are still loaded by hand ('hand').

export type MadeIn = 'hq' | 'hand';

/** What a game runs on. Kept beside the games list: a game missing here shows as "not described yet". */
interface ContentFacts {
  /** What one unit of its content is, in a few words. */
  content: string;
  madeIn: MadeIn;
  /** How it is made today, one line. */
  how: string;
  /** What it shares content with (game names or sources). */
  shares: string[];
  /** Ranked play counts for the ladder. */
  ranked?: boolean;
  /** For a game without a calendar: where its content sits. */
  pool?: string;
}

const BANK = 'the question bank';
export const CONTENT_FACTS: Readonly<Record<string, ContentFacts>> = {
  ranked: { content: 'Multiple-choice questions by category', madeIn: 'hq', how: 'Content Planner, Question Maker, Fact Checker and Quality Judge, Localizer, Locale Checker', shares: ['Friendly Kickoff', 'Daily challenges', 'Monday show', 'Partner games'], ranked: true, pool: 'Drawn from the question bank' },
  friendly: { content: 'The same questions as Kickoff', madeIn: 'hq', how: 'Uses the question bank', shares: ['Kickoff'], pool: 'Drawn from the question bank' },
  'zone-match': { content: 'Not described yet', madeIn: 'hand', how: 'Not described yet', shares: [], ranked: true, pool: 'No calendar' },
  'football-grid': { content: 'Boards and their criteria', madeIn: 'hand', how: 'Content releases loaded by a person', shares: ['Daily Tic Tac Toe'], pool: 'A pool of boards' },
  auction: { content: 'Player clue cards', madeIn: 'hand', how: 'Cards generated and loaded by a person', shares: [], pool: 'A pool of cards' },
  buscaminas: { content: 'Five rounds of 16 player cards', madeIn: 'hand', how: 'A builder proposes days, a person loads them', shares: ['Friend duels'] },
  pistas: { content: 'Ten footballers, ten clues each', madeIn: 'hq', how: 'Day Builder, Fact Checker, Localizer', shares: ['Friend duels'] },
  minuto: { content: 'Ten goals a day', madeIn: 'hq', how: 'Day Builder picks goals, Fact Checker, Localizer', shares: ['Friend duels'] },
  tenable: { content: 'A top-10 list', madeIn: 'hand', how: 'Built from files, loaded by a person', shares: ['Tenable rooms', 'the footballer data'] },
  darts501: { content: 'A category of footballers and their numbers', madeIn: 'hand', how: 'Built from files, loaded by a person', shares: ['Darts 501 rooms'] },
  draft: { content: 'A league, an era and a formation to draft in', madeIn: 'hq', how: 'HQ draws each day itself from the player pack, to the end of the game’s calendar', shares: ['Draft rooms'] },
  conexiones: { content: 'A board of 16 footballers in four groups', madeIn: 'hand', how: 'Built and fact-checked outside HQ, loaded by a person', shares: ['Connections rooms'] },
  'dato-falso': { content: 'Ten footballers, each with one false fact', madeIn: 'hand', how: 'Built outside HQ, loaded by a person', shares: ['Odd One Out rooms'] },
  codenames: { content: 'A board of cards and its clues', madeIn: 'hand', how: 'Built outside HQ, loaded by a person', shares: ['Codenames rooms'] },
  'football-race': { content: 'A race of four teams over real numbers', madeIn: 'hand', how: 'Built from a data release, loaded by a person', shares: ['Horserace rooms'] },
  'shared-player': { content: 'Ten pairs of clubs', madeIn: 'hand', how: 'Built from the footballer data, loaded by a person', shares: ['Name Chain', 'the footballer data'] },
  'name-chain': { content: 'A starting footballer', madeIn: 'hq', how: 'HQ draws each day itself from the footballer data and keeps a month ahead', shares: ['Played for Both', 'the footballer data'] },
  'grid-daily': { content: 'One Tic Tac Toe board', madeIn: 'hand', how: 'A script picks a board from the Tic Tac Toe pool', shares: ['Football Tic Tac Toe'] },
  'daily-challenges': { content: 'Questions by type, and card sets', madeIn: 'hand', how: 'The old nightly pipeline, outside HQ', shares: [BANK], pool: 'Drawn on the day from the question bank' },
  aproximado: { content: 'Number questions about footballers', madeIn: 'hand', how: 'Not described yet', shares: [], pool: 'A pool of questions' },
  'party-quiz': { content: 'Questions from the question bank', madeIn: 'hq', how: 'Uses the question bank', shares: ['Kickoff'], pool: 'Drawn from the question bank' },
  duels: { content: 'The daily games’ rounds, kept apart from the daily calendar', madeIn: 'hand', how: 'A pool per game', shares: ['Minesweeper', 'What Minute?', 'Football Clues'], pool: 'A pool per game' },
  'free-kicks': { content: 'Questions from the question bank', madeIn: 'hq', how: 'Uses the question bank', shares: ['Kickoff'], pool: 'Drawn from the question bank' },
  'squad-spin': { content: 'A file of squads', madeIn: 'hand', how: 'One content file loaded by a person', shares: [], pool: 'Fixed content' },
  'guess-the-goal': { content: 'Famous goals as animations', madeIn: 'hand', how: 'Loaded by a person', shares: [], pool: 'Fixed content' },
  orshabatoba: { content: 'A pack of questions for each show', madeIn: 'hq', how: 'Built from the question bank, Show Checker, then a person approves', shares: [BANK] },
  'weekend-league': { content: 'Questions from the question bank', madeIn: 'hq', how: 'Uses the question bank', shares: [BANK], pool: 'Drawn from the question bank' },
  'partner-games': { content: 'Questions from the question bank', madeIn: 'hq', how: 'Uses the question bank', shares: ['Kickoff'], pool: 'Drawn from the question bank' },
};

/** A day in a game's calendar. 'off' = the game has nothing that day by design (a weekly show, or past its calendar's end). */
export type DayState = 'live' | 'ready' | 'waiting' | 'making' | 'none' | 'off';
export interface DayCell {
  day: string;
  state: DayState;
}

export interface ContentGame {
  key: string;
  name: string;
  group: GameGroup;
  state: GameState;
  ranked: boolean;
  what: string;
  content: string;
  madeIn: MadeIn;
  how: string;
  shares: string[];
  /** Its days, for a game with a calendar; null for a game that draws from a pool. */
  calendar: { cells: DayCell[]; daysLeft: number; storedThrough: string | null; limitedBy: RunwayRow['limitedBy'] | null } | null;
  /** Where its content sits, for a game without a calendar. */
  pool: string | null;
}

export interface ContentMap {
  today: string;
  days: string[];
  games: ContentGame[];
  /** How many of the listed games are made in HQ. */
  madeInHq: number;
}

export const MAX_DAYS = 60;
const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const isMonday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay() === 1;

/** Pure: a calendar game's cells. `making`: agents have rounds on their way, so the first missing day is being made. */
export function calendarCells(days: readonly string[], stored: ReadonlySet<string>, today: string, lastAllowed: string | null, making: boolean): DayCell[] {
  let marked = false;
  return days.map((day) => {
    if (lastAllowed !== null && day > lastAllowed) return { day, state: 'off' as const };
    if (stored.has(day)) return { day, state: day === today ? ('live' as const) : ('ready' as const) };
    if (making && !marked) {
      marked = true;
      return { day, state: 'making' as const };
    }
    return { day, state: 'none' as const };
  });
}

/**
 * Pure: the weekly show's cells. Only Mondays have a show. `loaded`: the days the show already has a pack to play
 * (approved here, or loaded by hand); `packs`: where HQ's own pack for a day stands. A checked pack waits for a person,
 * also when it is a change to a pack already loaded.
 */
export function showCells(days: readonly string[], packs: ReadonlyMap<string, string>, loaded: ReadonlySet<string>, today: string): DayCell[] {
  return days.map((day) => {
    if (!isMonday(day)) return { day, state: 'off' as const };
    const status = packs.get(day);
    if (status === 'ready') return { day, state: 'waiting' as const };
    if (status === 'approved' || loaded.has(day)) return { day, state: day === today ? ('live' as const) : ('ready' as const) };
    return { day, state: status ? ('making' as const) : ('none' as const) };
  });
}

/** Games the page lists: everything on the site, beta included; retired and switched-off games are left out. */
export const listedGames = (): ReadonlyArray<(typeof GAMES)[number]> => GAMES.filter((g) => !['retired', 'off'].includes(g.state()));

const mapCache = ttlCache<string, ContentMap>(60_000);

async function build(span: number, now: Date): Promise<ContentMap> {
  const today = releaseDay(now);
  const days = Array.from({ length: span }, (_, i) => addDays(today, i));
  const last = days[days.length - 1]!;
  const runway = await dailyRunway(now);
  const present = new Set(
    (await sql<Array<{ table_name: string }>>`
      SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY(${DAILY_GAMES.map((g) => g.table)})`).map((r) => r.table_name),
  );
  const tables = DAILY_GAMES.filter((g) => present.has(g.table));
  const stored = new Map<string, Set<string>>();
  if (tables.length > 0) {
    // One statement for every game (table names come from the fixed list, never from input).
    // A Tic Tac Toe board that is only reserved is not played yet: the game leaves such a day out, and so does this.
    const parts = tables.map((g) => `SELECT '${g.key}' AS key, day::text AS day FROM public.${g.table} WHERE day BETWEEN $1::date AND $2::date${g.key === 'grid-daily' ? ` AND NOT (board ? 'reserved')` : ''}`);
    for (const r of await sql.unsafe<Array<{ key: string; day: string }>>(parts.join(' UNION ALL '), [today, last])) {
      if (!stored.has(r.key)) stored.set(r.key, new Set());
      stored.get(r.key)!.add(r.day);
    }
  }
  const making = new Set(
    (await sql<Array<{ game: string }>>`
      SELECT DISTINCT game FROM harness.day_rounds WHERE status IN ('planned', 'written', 'checked', 'localized', 'ready')`).map((r) => r.game),
  );
  const packs = new Map(
    (await sql<Array<{ day: string; status: string }>>`
      SELECT event_date::text AS day, status FROM harness.show_packs WHERE slug = ${SHOW_PACK_SLUGS[0]} AND event_date BETWEEN ${today}::date AND ${last}::date`).map((r) => [r.day, r.status] as const),
  );

  const loaded = new Set(
    (await sql<Array<{ day: string }>>`
      SELECT event_date::text AS day FROM wl_show_packs WHERE slug = ${SHOW_PACK_SLUGS[0]} AND event_date BETWEEN ${today}::date AND ${last}::date`).map((r) => r.day),
  );

  const games: ContentGame[] = listedGames().map((g) => {
    const facts = CONTENT_FACTS[g.key];
    const daily = DAILY_GAMES.find((d) => d.key === g.key);
    const row = runway.find((r) => r.key === g.key);
    let calendar: ContentGame['calendar'] = null;
    if (daily && present.has(daily.table)) {
      calendar = {
        cells: calendarCells(days, stored.get(g.key) ?? new Set(), today, row?.calendarEnds ?? null, making.has(g.key)),
        daysLeft: row?.daysLeft ?? 0,
        storedThrough: row?.storedThrough ?? null,
        limitedBy: row?.limitedBy ?? null,
      };
    } else if (g.key === 'orshabatoba') {
      const cells = showCells(days, packs, loaded, today);
      const next = cells.find((c) => c.state !== 'off');
      calendar = { cells, daysLeft: next && next.state !== 'none' ? Math.round((Date.parse(next.day) - Date.parse(today)) / DAY_MS) : 0, storedThrough: null, limitedBy: null };
    }
    return {
      key: g.key,
      name: g.name,
      group: g.group,
      state: g.state(),
      ranked: facts?.ranked ?? false,
      what: g.what,
      content: facts?.content ?? 'Not described yet',
      madeIn: facts?.madeIn ?? 'hand',
      how: facts?.how ?? 'Not described yet',
      shares: facts?.shares ?? [],
      calendar,
      pool: calendar ? null : (facts?.pool ?? 'No calendar'),
    };
  });
  return { today, days, games, madeInHq: games.filter((g) => g.madeIn === 'hq').length };
}

// ── one day of one game ──

/**
 * How to read a stored day, per game: fixed SQL (no input in it) that gives a title, the lines a person reads, and one
 * translated text of the day to count its languages from.
 */
const names = (array: string, path: string) => `jsonb_path_query_array(${array}, '${path}')`;
export const DAY_READERS: Readonly<Record<string, { title: string; items: string; text: string }>> = {
  buscaminas: { title: `'Round clues'`, items: names('board', '$.rounds[*].prompt.en'), text: `board->'rounds'->0->'prompt'` },
  pistas: { title: `'Footballers to guess'`, items: names('rounds', '$[*].answer.display.en'), text: `rounds->0->'answer'->'display'` },
  minuto: {
    title: `'Goals'`,
    items: `(SELECT jsonb_agg((g->'scorer'->'name'->>'en') || ': ' || (g->'home'->'name'->>'en') || ' v ' || (g->'away'->'name'->>'en') || ', ' || (g->>'date')) FROM jsonb_array_elements(goals) g)`,
    text: `goals->0->'scorer'->'name'`,
  },
  tenable: { title: `list->'title'->>'en'`, items: `jsonb_build_array(list->'note'->>'en', jsonb_array_length(list->'slots') || ' answers')`, text: `list->'title'` },
  darts501: { title: `category->'title'->>'en'`, items: `jsonb_build_array(category->'note'->>'en', jsonb_array_length(category->'entries') || ' footballers to choose from')`, text: `category->'title'` },
  draft: {
    title: `'Draft setup'`,
    items: `jsonb_build_array('League: ' || (setup->>'leagueId'), 'Era: ' || (setup->>'era'), 'Formation: ' || (setup->>'formation'))`,
    text: `NULL::jsonb`,
  },
  conexiones: { title: `'Groups'`, items: names('board', '$.board.groups[*].link.en'), text: `board->'board'->'groups'->0->'link'` },
  'dato-falso': { title: `'Footballers'`, items: names('cards', '$.cards[*].player.name.en'), text: `cards->'cards'->0->'player'->'name'` },
  codenames: { title: `'Clues'`, items: names('board', '$.clues[*].word.en'), text: `board->'clues'->0->'word'` },
  'football-race': { title: `race->'data'->'tournament'->'label'->>'en'`, items: `race->'racers'`, text: `race->'data'->'tournament'->'label'` },
  'shared-player': {
    title: `'Club pairs'`,
    items: `(SELECT jsonb_agg((p->'a'->'label'->>'en') || ' and ' || (p->'b'->'label'->>'en')) FROM jsonb_array_elements(pairs->'pairs') p)`,
    text: `pairs->'pairs'->0->'a'->'label'`,
  },
  'name-chain': { title: `'Starting footballer'`, items: `jsonb_build_array('The game draws the start from the footballer data. The day stores only the draw.')`, text: `NULL::jsonb` },
  'grid-daily': {
    title: `'Board'`,
    items: `jsonb_build_array(CASE WHEN board ? 'reserved' THEN 'A board is reserved for this day and not published yet.' ELSE 'A board from the Tic Tac Toe pool.' END)`,
    text: `NULL::jsonb`,
  },
};

export interface ContentDay {
  game: string;
  name: string;
  day: string;
  stored: boolean;
  /** The day's number in the game (day 1 was its first). */
  number: number | null;
  title: string | null;
  items: string[];
  /** Languages the day is written in; empty when the day holds no text of its own. */
  languages: string[];
  storedAt: string | null;
}

/** Pure: a reader's row as the page shows it (nulls and non-text dropped). */
export function dayView(game: { key: string; name: string }, day: string, row: { number: number; title: string | null; items: unknown; languages: string[] | null; stored_at: Date } | undefined): ContentDay {
  if (!row) return { game: game.key, name: game.name, day, stored: false, number: null, title: null, items: [], languages: [], storedAt: null };
  const items = Array.isArray(row.items) ? row.items.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.slice(0, 300)) : [];
  return { game: game.key, name: game.name, day, stored: true, number: row.number, title: row.title, items, languages: [...(row.languages ?? [])].sort(), storedAt: new Date(row.stored_at).toISOString() };
}

export const contentMap = {
  /** Every listed game with its next `span` days. Cached a minute. */
  overview(span = 14, now: Date = new Date()): Promise<ContentMap> {
    const n = Math.min(MAX_DAYS, Math.max(7, Math.trunc(span) || 14));
    return mapCache.get(String(n), () => build(n, now));
  },

  /** What players get from one game on one day. */
  async day(gameKey: string, day: string): Promise<ContentDay> {
    const game = listedGames().find((g) => g.key === gameKey);
    const daily = DAILY_GAMES.find((d) => d.key === gameKey);
    const reader = DAY_READERS[gameKey];
    // The weekly show has days in the map but is read in its own tab, question by question.
    if (!game || !daily || !reader) throw new NotFoundError('The days of this game cannot be read here');
    const [row] = await sql.unsafe<Array<{ number: number; title: string | null; items: unknown; languages: string[] | null; stored_at: Date }>>(
      `SELECT number, ${reader.title} AS title, ${reader.items} AS items,
              (SELECT array_agg(k) FROM jsonb_object_keys(COALESCE(${reader.text}, '{}'::jsonb)) k) AS languages, updated_at AS stored_at
         FROM public.${daily.table} WHERE day = $1::date`,
      [day],
    );
    return dayView(game, day, row);
  },

  clearCache(): void {
    mapCache.clear();
  },
};
