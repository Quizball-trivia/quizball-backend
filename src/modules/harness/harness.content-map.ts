import { sql } from '../../db/index.js';
import { NotFoundError } from '../../core/errors.js';
import { releaseDay } from '../buscaminas/buscaminas.days.js';
import { ttlCache } from '../hq/hq.cache.js';
import { footballGridHqService } from '../football-grid/football-grid-hq.service.js';
import { boardLines } from '../football-grid/football-grid.reading.js';
import { SHOW_PACK_SLUGS } from '../weekend-league/show-packs/show-pack.js';
import { cardDetectiveToday } from '../daily-challenges/card-detective.days.js';
import { DAY_GAMES } from './harness.days.js';
import { byNewGame } from '../games/new-games.js';
import { codeOf } from '../new-games/new-games.code.js';
import { CARD_DETECTIVE, cardPool, poolSays } from './harness.days.cards.js';
import { isDrawnGame } from './harness.days.drawn.js';
import { newDayReader } from './harness.days.new.js';
import { GAMES, type GameGroup, type GameState } from './harness.games.js';
import { DAILY_GAMES, dailyRunway, notPlayable, type RunwayRow } from './harness.runway.js';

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
  friendly: { content: 'The same questions as Old Kickoff', madeIn: 'hq', how: 'Uses the question bank', shares: ['Old Kickoff (phone app)'], pool: 'Drawn from the question bank' },
  'zone-match': { content: 'Multiple-choice questions by category, and number questions about the same category', madeIn: 'hq', how: 'Multiple-choice questions come from the question bank and the Kick Off Writer; number questions are counted from match data or taken from the question bank. Two AI checkers of different makers must agree before any goes live; the daily check keeps checking and adding', shares: [BANK], ranked: true, pool: 'A private pool of questions per category' },
  'football-grid': { content: '3×3 boards: three rows, three columns, and every footballer who fits each square', madeIn: 'hand', how: 'Boards were built once from public football data by a script; their answers grow every night from the football database, and a right answer our list does not know is looked up while the player waits', shares: ['Daily Tic Tac Toe'], pool: 'A pool of boards' },
  auction: { content: 'Packs of footballers', madeIn: 'hand', how: 'Packs a person puts together; every day a program compares each footballer with the football database, corrects his clubs and brings in new ones; positions, values and ratings are worked out from our records. The older Auction, still in old phone apps, uses clue cards', shares: [], pool: 'Packs of footballers' },
  buscaminas: { content: 'Five rounds of 16 player cards', madeIn: 'hq', how: 'HQ makes each day itself from the rounds a person loaded, the checked Tic Tac Toe answers and the footballers’ career pages, and keeps a month ahead', shares: ['Friend duels', 'Football Tic Tac Toe'] },
  pistas: { content: 'Ten footballers, ten clues each', madeIn: 'hq', how: 'Day Builder, Fact Checker, Localizer', shares: ['Friend duels'] },
  minuto: { content: 'Ten goals a day', madeIn: 'hq', how: 'Day Builder picks goals, Fact Checker, Localizer', shares: ['Friend duels'] },
  tenable: { content: 'A top-10 list', madeIn: 'hq', how: 'HQ gives each day a list from those a script works out from match records, a different kind every day, and keeps a month ahead', shares: ['Tenable rooms', 'the footballer data'] },
  darts501: { content: 'A category of footballers and their numbers', madeIn: 'hq', how: 'A program counts every day which boards the football database can make, checks them and adds new days. Friends and online play a set of their own; for friends HQ adds the boards of days played more than a month ago that the Quality Reader calls good', shares: ['Darts 501 rooms'] },
  draft: { content: 'A league, an era and a formation to draft in', madeIn: 'hq', how: 'HQ draws each day itself from the player pack, to the end of the game’s calendar; code plays each day through before players get it and draws a bad one again', shares: ['Draft rooms'] },
  conexiones: { content: 'A board of 16 footballers in four groups', madeIn: 'hq', how: 'HQ makes each board itself from the checked Tic Tac Toe answers and the footballers’ career pages, and keeps a month ahead', shares: ['Connections rooms', 'Football Tic Tac Toe'] },
  'dato-falso': { content: 'Ten footballers, each with one false fact', madeIn: 'hq', how: 'HQ makes each day itself from the checked Tic Tac Toe answers and the footballers’ career pages, and keeps a month ahead', shares: ['Odd One Out rooms', 'Football Tic Tac Toe'] },
  'card-detective': { content: 'Ten football cards', madeIn: 'hq', how: 'HQ deals each day from the stored cards by how many players solved each one, and keeps a month ahead', shares: ['Partner games'] },
  codenames: { content: 'A board of 25 words in each language, and its four clues', madeIn: 'hq', how: 'HQ deals each day’s boards itself from the checked word lists and keeps a month ahead; the Day Judge reads every board before its day, and one with a fault code finds, or that a second AI of another maker finds bad too, is dealt again', shares: ['Codenames rooms'] },
  'football-race': { content: 'A race of four teams over real numbers', madeIn: 'hq', how: 'HQ deals each day’s four nations itself from the tournament data and keeps a month ahead; code checks every race before its day and deals a bad one again', shares: ['Horserace rooms'] },
  'shared-player': { content: 'Ten pairs of clubs', madeIn: 'hq', how: 'HQ picks each day’s pairs itself from the checked Tic Tac Toe answers and keeps a month ahead; right answers found later are added every night', shares: ['Name Chain', 'the footballer data', 'Football Tic Tac Toe'] },
  'sky-shot': { content: 'Seven questions, each with its answers by rarity', madeIn: 'hq', how: 'The Sky Shot builder writes questions and answers, two separate AI readers check each one, and days of seven are built from the good ones; HQ shows every answer with its source', shares: [] },
  'name-chain': { content: 'A starting footballer', madeIn: 'hq', how: 'HQ draws each day itself from the footballer data and keeps a month ahead', shares: ['Played for Both', 'the footballer data'] },
  'grid-daily': { content: 'One Tic Tac Toe board', madeIn: 'hq', how: 'HQ picks each day’s board itself from the Tic Tac Toe pool and keeps a month ahead', shares: ['Football Tic Tac Toe'] },
  'daily-challenges': { content: 'Questions by type', madeIn: 'hq', how: 'The Daily questions maker takes some of the waiting drafts each day; agents judge, answer, fact-check, translate and read each one, and the good ones go live by themselves. Missing XI and Pass Chain are made by scripts a person runs', shares: [BANK, 'Partner games'], pool: 'Drawn on the day from the question bank' },
  aproximado: { content: 'Number questions about football', madeIn: 'hq', how: 'HQ takes the good, checked number questions of Kick Off by itself, beside an older set a person loaded from match data', shares: ['Kick Off'], pool: 'A pool of questions' },
  'party-quiz': { content: 'Questions from the question bank', madeIn: 'hq', how: 'Uses the question bank', shares: ['Old Kickoff (phone app)'], pool: 'Drawn from the question bank' },
  duels: { content: 'Rounds of the daily games', madeIn: 'hq', how: 'HQ takes the rounds of daily games played more than a month ago that the Quality Reader calls good, beside a set per game a person loaded for duels only', shares: ['Minesweeper', 'What Minute?', 'Who Am I?', 'Last Answer Standing'], pool: 'A pool per game' },
  'free-kicks': { content: 'Questions from the question bank', madeIn: 'hq', how: 'Uses the question bank', shares: ['Old Kickoff (phone app)'], pool: 'Drawn from the question bank' },
  'squad-spin': { content: 'Squads, and who fits each prize', madeIn: 'hq', how: 'A program works the squads out from the football database and adds new footballers every night', shares: ['the footballer data'], pool: 'Fixed content' },
  'guess-the-goal': { content: 'Famous goals as animations', madeIn: 'hq', how: 'Goal maker draws each goal from its video clip, then a person looks at it', shares: [], pool: 'Fixed content' },
  orshabatoba: { content: 'A pack of questions for each show', madeIn: 'hq', how: 'Built from the question bank, Show Checker, then a person approves', shares: [BANK] },
  'weekend-league': { content: 'Questions from the question bank', madeIn: 'hq', how: 'Uses the question bank', shares: [BANK], pool: 'Drawn from the question bank' },
  'partner-games': { content: 'Questions from the question bank', madeIn: 'hq', how: 'Kickoff uses the question bank. The daily games draw from a set of their own: HQ adds the new Daily Challenges questions that fit them, beside what a person copied', shares: ['Old Kickoff (phone app)', 'Daily challenges'], pool: 'Drawn from the question bank' },
  ...byNewGame((g) => ({ content: g.content, madeIn: 'hq' as const, how: g.how, shares: [...g.shares] })),
};

/** Games that play questions out of the question bank. */
export const QUESTION_BANK_GAMES: ReadonlySet<string> = new Set(['ranked', 'friendly', 'daily-challenges', 'party-quiz', 'free-kicks', 'orshabatoba', 'weekend-league', 'partner-games']);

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
  /** A stock nothing can add to: on how many days players still get something new, and what follows. Null for every other game. */
  lasts: { days: number; says: string } | null;
  /** It plays questions from the question bank: categories and questions are made for it in the Library. */
  questionBank: boolean;
  /** HQ can add its missing days when a person asks (the Day Builder's games and the ones HQ draws itself). */
  canBuildDays: boolean;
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
 * Pure: the weekly show's cells. Only Mondays have a show, and it runs on Georgian time (`today` is the day there). `loaded`: the days the show already has a pack to play
 * (approved here, or loaded by hand); `packs`: where HQ's own pack for a day stands. A checked pack waits for a person,
 * also when it is a change to a pack already loaded.
 */
export function showCells(days: readonly string[], packs: ReadonlyMap<string, string>, loaded: ReadonlySet<string>, today: string): DayCell[] {
  return days.map((day) => {
    // `today` is the show's own day (Georgia): a Monday that is over there has no show left, whatever day the daily games are on.
    if (!isMonday(day) || day < today) return { day, state: 'off' as const };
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
    const parts = tables.map((g) => `SELECT '${g.key}' AS key, day::text AS day FROM public.${g.table} WHERE day BETWEEN $1::date AND $2::date${notPlayable(g.key)}`);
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

  const cards = present.has(CARD_DETECTIVE.table) ? await cardPool(sql, cardDetectiveToday(now)) : null;

  const games: ContentGame[] = listedGames().map((g) => {
    const facts = CONTENT_FACTS[g.key];
    const daily = DAILY_GAMES.find((d) => d.key === g.key);
    const row = runway.find((r) => r.key === g.key);
    let calendar: ContentGame['calendar'] = null;
    if (daily && present.has(daily.table)) {
      calendar = {
        cells: calendarCells(days, stored.get(g.key) ?? new Set(), daily.today?.(now) ?? today, row?.calendarEnds ?? null, making.has(g.key)),
        daysLeft: row?.daysLeft ?? 0,
        storedThrough: row?.storedThrough ?? null,
        limitedBy: row?.limitedBy ?? null,
      };
    } else if (g.key === 'orshabatoba') {
      const showToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tbilisi' }).format(now);
      const cells = showCells(days, packs, loaded, showToday);
      const next = cells.find((c) => c.state !== 'off');
      calendar = { cells, daysLeft: next && next.state !== 'none' ? Math.max(0, Math.round((Date.parse(next.day) - Date.parse(showToday)) / DAY_MS)) : 0, storedThrough: null, limitedBy: null };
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
      lasts: g.key === 'card-detective' && cards ? { days: cards.days, says: poolSays(cards) } : null,
      questionBank: QUESTION_BANK_GAMES.has(g.key),
      canBuildDays: Object.hasOwn(DAY_GAMES, g.key) || isDrawnGame(g.key),
    };
  });
  return { today, days, games, madeInHq: games.filter((g) => g.madeIn === 'hq').length };
}

// ── one day of one game ──

/** A block of a day as a person reads it: a round, a list, a group. */
export interface DaySection {
  title: string;
  lines: string[];
}

type J = Record<string, unknown>;
const obj = (v: unknown): J => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
/** The English of a translated text (or the text itself when it is not translated). */
const en = (v: unknown): string => (typeof v === 'string' ? v : str(obj(v).en));
const langs = (v: unknown): string[] => Object.keys(obj(v)).filter((k) => /^[a-z]{2}$/.test(k)).sort();
const clean = (lines: string[]) => lines.map((l) => l.trim()).filter(Boolean);
/** Pure: the lines of a section as a page shows them. The readers themselves cut nothing: the Doubt Checker needs the whole text. */
export const pageLines = (lines: readonly string[]): string[] => lines.map((l) => l.slice(0, 400));

export interface DayReader {
  /** The day's payload column. */
  column: string;
  /** Entity ids whose names the reader needs. They are read from the directory the day itself names (its kind and release). */
  entities?: (payload: J) => string[];
  read: (payload: J, name: (id: string) => string, extra: J) => { sections: DaySection[]; languages: string[] };
}

/**
 * How to read a stored day, per game. Pure: the payload in, what a person reads out. Nothing here judges the
 * content: it is shown as it is stored, answers included (this page is for admins only).
 */
export const DAY_READERS: Readonly<Record<string, DayReader>> = {
  buscaminas: {
    column: 'board',
    read: (p, _n, extra) => {
      const answers = obj(extra.answers);
      const rounds = arr(p.rounds).map(obj);
      return {
        languages: langs(rounds[0]?.prompt),
        sections: rounds.map((r) => {
          const fits = new Set(arr(answers[str(r.id)]).map(str));
          const cards = arr(r.cards).map(obj);
          return {
            title: `${en(r.prompt)}${r.difficulty ? ` (${str(r.difficulty)})` : ''}`,
            lines: clean([`Fit: ${cards.filter((c) => fits.has(str(c.id))).map((c) => str(c.name)).join(', ')}`, `Mines: ${cards.filter((c) => !fits.has(str(c.id))).map((c) => str(c.name)).join(', ')}`]),
          };
        }),
      };
    },
  },
  pistas: {
    column: 'rounds',
    read: (p) => {
      const rounds = arr(p.value).map(obj);
      return {
        languages: langs(obj(rounds[0]?.answer).display),
        sections: rounds.map((r) => ({ title: `${en(obj(r.answer).display)}${r.difficulty ? ` (${str(r.difficulty)})` : ''}`, lines: clean(arr(r.clues).map((c) => en(obj(c).text))) })),
      };
    },
  },
  minuto: {
    column: 'goals',
    read: (p) => {
      const goals = arr(p.value).map(obj);
      const goal = (g: J): DaySection => {
        const minute = obj(g.minute);
        const added = Number(minute.added) > 0 ? `+${str(minute.added)}` : '';
        return { title: `${en(obj(g.scorer).name)}: ${en(obj(g.home).name)} v ${en(obj(g.away).name)}, ${str(g.date)}`, lines: clean([
          `Minute ${str(minute.base)}${added}${g.tier ? ` (${str(g.tier)})` : ''}`,
          // The player sees both: who scored twice is told apart by them.
          Array.isArray(g.scoreAfter) && Array.isArray(g.score) ? `It made it ${arr(g.scoreAfter).map(str).join('–')}, the match ended ${arr(g.score).map(str).join('–')}` : '',
        ]) };
      };
      return { languages: langs(obj(goals[0]?.scorer).name), sections: goals.map(goal) };
    },
  },
  tenable: {
    column: 'list',
    entities: (p) => arr(p.slots).map(obj).flatMap((s) => [str(s.eid), ...arr(s.also).map(str)]),
    read: (p, name) => ({
      languages: langs(p.title),
      sections: [
        { title: en(p.title), lines: clean(arr(p.slots).map(obj).map((s, i) => `${i + 1}. ${name(str(s.eid))}${obj(s.figure).value !== undefined ? ` (${str(obj(s.figure).value)})` : ''}${arr(s.also).length ? `, also right: ${arr(s.also).map((e) => name(str(e))).join(', ')}` : ''}`)) },
        ...(en(p.note) ? [{ title: 'The rule of the list', lines: clean([en(p.note)]) }] : []),
      ],
    }),
  },
  darts501: {
    column: 'category',
    entities: (p) => arr(p.entries).map(obj).sort((a, b) => Number(b.value) - Number(a.value)).slice(0, 15).map((e) => str(e.eid)),
    read: (p, name) => {
      const entries = arr(p.entries).map(obj).sort((a, b) => Number(b.value) - Number(a.value));
      return {
        languages: langs(p.title),
        sections: [
          { title: en(p.title), lines: clean([`${entries.length} footballers can be named${p.unit ? `, counted in ${str(p.unit)}` : ''}.`, en(p.note)]) },
          { title: 'The highest numbers', lines: clean(entries.slice(0, 15).map((e) => `${name(str(e.eid))}: ${str(e.value)}`)) },
        ],
      };
    },
  },
  draft: {
    column: 'setup',
    read: (p) => ({ languages: [], sections: [{ title: 'Draft setup', lines: clean([`League: ${str(p.leagueId)}`, `Era: ${str(p.era)}`, `Formation: ${str(p.formation)}`]) }] }),
  },
  conexiones: {
    column: 'board',
    read: (p) => {
      const board = obj(p.board);
      const tiles = new Map(arr(board.tiles).map(obj).map((t) => [str(t.id), en(t.name)]));
      const groups = arr(board.groups).map(obj);
      return { languages: langs(groups[0]?.link), sections: groups.map((g) => ({ title: en(g.link), lines: clean(arr(g.members).map((m) => tiles.get(str(m)) ?? str(m))) })) };
    },
  },
  'dato-falso': {
    column: 'cards',
    read: (p) => {
      const cards = arr(p.cards).map(obj);
      return {
        languages: langs(obj(cards[0]?.player).name),
        sections: cards.map((c) => ({
          title: en(obj(c.player).name),
          lines: clean([...arr(c.options).map(obj).map((o, i) => `${en(o.label)}${i === Number(c.fake) ? ' (the false one)' : ''}`), en(c.explain)]),
        })),
      };
    },
  },
  codenames: {
    column: 'boards',
    read: (p) => {
      const languages = Object.keys(p);
      return {
        languages,
        sections: languages.map((lang) => ({
          title: lang.toUpperCase(),
          lines: clean(arr(obj(p[lang]).clues).map(obj).map((c) => {
            const word = new Map(arr(obj(p[lang]).cards).map(obj).map((k) => [str(k.id), str(k.word)]));
            return `${str(c.word)} (${str(c.count)}): ${arr(c.cards).map(obj).map((k) => word.get(str(k.id)) ?? str(k.id)).join(', ')}`;
          })),
        })),
      };
    },
  },
  'football-race': {
    column: 'race',
    read: (p) => {
      const data = obj(p.data);
      const label = obj(data.tournament).label;
      return {
        languages: langs(label),
        sections: [
          { title: en(label) || 'Race', lines: clean(arr(p.racers).map(str)) },
          { title: 'Numbers they race over', lines: clean(arr(data.metrics).map(obj).filter((m) => m.unwanted !== true).map((m) => en(m.label))) },
        ],
      };
    },
  },
  'card-detective': {
    column: 'cards',
    read: (p) => {
      const cards = arr(p.cards).map(obj);
      const inAll = cards.length ? cards.map((c) => arr(c.languages).map(str)).reduce((a, b) => a.filter((l) => b.includes(l))) : [];
      return {
        languages: [...inAll].sort(),
        sections: cards.map((c) => ({
          title: `${str(c.name)} (${str(c.edition)})`,
          lines: clean([
            [str(c.position), str(c.nation), str(c.club), str(c.league)].filter(Boolean).join(', '),
            `Rating ${str(c.overall)}: ${Object.entries(obj(c.stats)).map(([k, v]) => `${k} ${str(v)}`).join(', ')}`,
            `Dealt as: ${str(c.level)}`,
          ]),
        })),
      };
    },
  },
  'shared-player': {
    column: 'pairs',
    entities: (p) => arr(p.pairs).map(obj).flatMap((pair) => arr(pair.accepted).slice(0, Math.max(1, Math.min(5, Number(pair.examples) || 3))).map(str)),
    read: (p, name) => {
      const pairs = arr(p.pairs).map(obj);
      return {
        languages: langs(obj(pairs[0]?.a).label),
        sections: pairs.map((pair) => {
          const accepted = arr(pair.accepted).map(str);
          const shown = accepted.slice(0, Math.max(1, Math.min(5, Number(pair.examples) || 3))).map(name).filter(Boolean);
          return { title: `${en(obj(pair.a).label)} and ${en(obj(pair.b).label)}`, lines: clean([`${accepted.length} footballers fit${shown.length ? `, for example ${shown.join(', ')}` : ''}.`]) };
        }),
      };
    },
  },
  'sky-shot': {
    column: 'prompts',
    read: (p) => {
      const prompts = arr(p.prompts).map(obj);
      return {
        languages: langs(prompts[0]?.question),
        sections: prompts.map((prompt) => ({ title: en(prompt.question), lines: [`${arr(prompt.answers).length} answers stored${prompt.open ? '; the live check decides the ones not stored' : ''}.`] })),
      };
    },
  },
  'name-chain': {
    column: 'chain',
    read: () => ({ languages: [], sections: [{ title: 'Starting footballer', lines: ['The game draws the start from the footballer data. The day stores only the draw.'] }] }),
  },
  'grid-daily': {
    column: 'board',
    // The day stores only which board it is; its headings come with it (day(), below). Without them there is no title, so no reader takes the sentence for a board.
    read: (p, _name, { rows, columns, cells }) => ({ languages: [], sections: [Array.isArray(rows) && Array.isArray(columns) && rows.length === 3
      ? { title: `${rows.join(', ')} × ${columns.join(', ')}`, lines: boardLines(rows as string[], columns as string[], arr(cells) as number[]) }
      : { title: '', lines: [p.reserved ? 'A board is reserved for this day and not published yet.' : 'A board from the Tic Tac Toe pool.'] }] }),
  },
  ...byNewGame((g) => newDayReader(codeOf(g.key)!)),
};

/** Pure: the directory a day's ids are read from. A day of club pairs names footballers; a list or a category says its kind. */
export function directoryOf(payload: Record<string, unknown>): { kind: string; release: string } {
  return { kind: typeof payload.kind === 'string' ? payload.kind : 'player', release: typeof payload.release === 'string' ? payload.release : '' };
}

/** The names ids of one directory stand for. */
export async function entityNames({ kind, release }: { kind: string; release: string }, ids: readonly string[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids)].filter(Boolean).slice(0, 1000);
  if (wanted.length === 0) return new Map();
  // Footballers from the footballer release; clubs, nations and managers from the entities of their kind.
  const found = kind === 'player'
    ? await sql<Array<{ id: string; name: string }>>`SELECT pid AS id, name FROM wordgame_players WHERE release_id = ${release} AND pid = ANY(${wanted})`
    // As the game shows them: an English row corrects a release's own name (tenable.names.ts).
    : await sql<Array<{ id: string; name: string }>>`
        SELECT e.eid AS id, coalesce(d.name, e.name) AS name FROM tenable_entities e LEFT JOIN tenable_display_names d ON d.locale = 'en' AND d.kind = e.kind AND d.eid = e.eid
         WHERE e.release_id = ${release} AND e.kind = ${kind} AND e.eid = ANY(${wanted})`;
  return new Map(found.map((f) => [f.id, f.name]));
}

export interface ContentDay {
  game: string;
  name: string;
  day: string;
  stored: boolean;
  /** The day's number in the game (day 1 was its first). */
  number: number | null;
  sections: DaySection[];
  /** Languages the day is written in; empty when the day holds no text of its own. */
  languages: string[];
  storedAt: string | null;
  /** Of the content shown here: who changes the day names it, so nobody changes a day they have not seen. */
  version: string | null;
}

/** Pure: a stored day as the page shows it. A payload that is an array (rounds, goals) is passed to its reader as `{ value }`. */
export function dayView(
  game: { key: string; name: string },
  day: string,
  row: { number: number; payload: unknown; extra?: unknown; stored_at: Date; version?: string } | undefined,
  names: ReadonlyMap<string, string> = new Map(),
): ContentDay {
  const reader = DAY_READERS[game.key];
  if (!row || !reader) return { game: game.key, name: game.name, day, stored: false, number: null, sections: [], languages: [], storedAt: null, version: null };
  const payload = Array.isArray(row.payload) ? { value: row.payload } : obj(row.payload);
  const { sections, languages } = reader.read(payload, (id) => names.get(id) ?? id, obj(row.extra));
  return {
    game: game.key, name: game.name, day, stored: true, number: row.number,
    sections: sections.filter((s) => s.title || s.lines.length).slice(0, 40).map((s) => ({ title: s.title.slice(0, 200), lines: pageLines(s.lines.slice(0, 40)) })),
    languages, storedAt: new Date(row.stored_at).toISOString(), version: row.version ?? null,
  };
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
    // Column and table come from the fixed lists above, never from the request.
    const [row] = await sql.unsafe<Array<{ number: number; payload: unknown; extra: unknown; stored_at: Date; version: string }>>(
      `SELECT number, ${reader.column} AS payload, ${gameKey === 'buscaminas' ? `jsonb_build_object('answers', answers)` : `NULL::jsonb`} AS extra, updated_at AS stored_at, content_version::text AS version
         FROM public.${daily.table} WHERE day = $1::date${notPlayable(gameKey)}`,
      [day],
    );
    const shaped = row ? (Array.isArray(row.payload) ? { value: row.payload } : obj(row.payload)) : {};
    // The game judges a day against the release the day names, so its names are read from that one.
    const names = await entityNames(directoryOf(shaped), row && reader.entities ? reader.entities(shaped).slice(0, 200) : []);
    if (row && gameKey === 'grid-daily') row.extra = await footballGridHqService.headings(String(obj(row.payload).boardId ?? ''));
    return dayView(game, day, row, names);
  },

  clearCache(): void {
    mapCache.clear();
  },
};
