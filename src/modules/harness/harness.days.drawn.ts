import { randomBytes, randomInt, createHash } from 'node:crypto';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { releaseDay } from '../buscaminas/buscaminas.days.js';
import { draftCalendar } from '../draft/draft-daily.days.js';
import { gridDailyCalendar } from '../grid-daily/grid-daily.days.js';
import { draftPackSchema } from '../draft/draft.universe.js';
import { nameChainCalendar } from '../name-chain-daily/name-chain-daily.days.js';
import { nameChainPackSchema } from '../room/games/name-chain/name-chain.engine.js';
import { contentHash, WORDGAMES_CONTENT_LOCK } from '../wordgame-daily/wordgame-daily.seed.js';
import { DAYS_PER_ROUND, type DayMaker, type MadeDay } from './harness.days.facts.js';
import { noteWeak } from './harness.days.weak.js';
import { abandon, handToJudge, nextStep, sayBrought, turnedDown, type NextStep } from './harness.days.judge.js';
import { CONEXIONES } from './harness.days.connections.js';
import { buildCountryGridDays } from './harness.days.grid.countries.js';
import { buildGridDays, GRID_DAILY } from './harness.days.grid.js';
import { CARD_DETECTIVE } from './harness.days.cards.js';
import { BUSCAMINAS } from './harness.days.mines.js';
import { DATO_FALSO } from './harness.days.oddone.js';
import { SHARED_PLAYER } from './harness.days.pairs.js';
import { buildCountryPairs } from './harness.days.pairs.countries.js';
import { buildCountryRaces } from './harness.days.race.countries.js';
import { TOP_TEN } from './harness.days.top10.js';
import { buildCountryTop10 } from './harness.days.top10.countries.js';
import { NEW_MAKERS } from './harness.days.new.js';
import { byNewGame } from '../games/new-games.js';
import { listOf, noteLists, playersList } from './harness.lists.js';
import { FOOTBALL_RACE, FOOTBALL_RACE_CONTENT_LOCK, RACE_DAYS_PER_ROUND, raceRows } from './harness.days.race.js';
import { codenamesWordsCalendar, WORDS_START as CODENAMES_WORDS_START } from '../codenames/codenames.days.js';
import { addLanguages, boardsVersion, dealBoards, loadDecks, wordBoardsSchema } from '../codenames/codenames.word-days.js';
import { WORDS_BOARD } from '../room/games/codenames/codenames.rules.js';
import { footballRaceCalendar } from '../football-race/football-race.days.js';
import { bringSpares } from './harness.days.spare.js';
import { bringForward, codeOf, markPlain, withWishes, type Leans } from './harness.wishes.days.js';

// Drawn days: daily games whose day is a draw from data the game already has, with nothing to write or check.
// HQ keeps their days ahead of today by itself: no file, no person, no agent seat.
//
//   name-chain  a day is the footballer release that judges it and a random seed (the game draws the start from it)
//   draft       a day is the next league in turn, the standard era and formation, and a random seed
//   football-race  a day is four nations of a stored tournament and the stats that split them (harness.days.race.ts)
//   codenames   a day is one word board per language, dealt from the word lists the game already plays
//   grid-daily  a day is one board from the Tic Tac Toe pool, picked and published with care (harness.days.grid.ts)
//
// Days made from the checked football facts (harness.days.facts.ts), each game with its own rules for a good day:
//   shared-player  ten pairs of clubs and everyone who played for both (harness.days.pairs.ts)
//   dato-falso     ten footballers, each with four true claims and one his career rules out (harness.days.oddone.ts)
//   conexiones     sixteen footballers in four groups, with one way to sort them (harness.days.connections.ts)
//   buscaminas     twenty claims, each with twelve footballers it is true of and four mines (harness.days.mines.ts)
//   tenable        one list of ten, chosen from those worked out from match records (harness.days.top10.ts)
//   card-detective ten cards of the stored pool, which cannot grow (harness.days.cards.ts)
//
// Before a day made from the facts is stored, an AI editor reads it (harness.days.judge.ts).
//
// A stored day is never touched: only days that have no row are added, so a day someone has played stays as it is.

type Db = typeof sql;

const MAKERS = {
  'shared-player': SHARED_PLAYER,
  'dato-falso': DATO_FALSO,
  conexiones: CONEXIONES,
  buscaminas: BUSCAMINAS,
  tenable: TOP_TEN,
  'card-detective': CARD_DETECTIVE,
  ...NEW_MAKERS,
} satisfies Record<string, DayMaker>;
export const makerOf = (game: string): DayMaker | undefined => (Object.hasOwn(MAKERS, game) ? MAKERS[game as keyof typeof MAKERS] : undefined);

export const DRAWN_GAMES = {
  'name-chain': { label: 'Name Chain', table: 'name_chain_days', ahead: 30, calendar: nameChainCalendar },
  draft: { label: 'Football Draft', table: 'draft_days', ahead: 60, calendar: draftCalendar },
  'football-race': { label: FOOTBALL_RACE.label, table: FOOTBALL_RACE.table, ahead: FOOTBALL_RACE.ahead, calendar: footballRaceCalendar },
  codenames: { label: 'Codenames', table: 'codenames_word_days', ahead: 30, calendar: codenamesWordsCalendar },
  'grid-daily': { label: GRID_DAILY.label, table: GRID_DAILY.table, ahead: GRID_DAILY.ahead, calendar: gridDailyCalendar },
  ...MAKERS,
} as const;
export type DrawnGame = keyof typeof DRAWN_GAMES;
export const isDrawnGame = (game: string): game is DrawnGame => Object.hasOwn(DRAWN_GAMES, game);

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** Pure: the day the players of a game are on. */
export const todayOf = (game: DrawnGame, now: Date): string => makerOf(game)?.today?.(now) ?? releaseDay(now);

/** Pure: the days from today to `ahead` days after it that have no row yet and that the game's calendar allows. */
export function missingDays(today: string, ahead: number, stored: ReadonlySet<string>, lastAllowed: string): string[] {
  const out: string[] = [];
  for (let i = 0; i <= ahead; i++) {
    const day = addDays(today, i);
    if (day > lastAllowed) break;
    if (!stored.has(day)) out.push(day);
  }
  return out;
}

/** Pure: a Name Chain day. `seed`: 0 to 2^32 - 1. */
export function nameChainDay(day: string, release: string, seed: number): MadeDay {
  const content = nameChainPackSchema.parse({ release, seed });
  return { day, number: nameChainCalendar.dayNumber(day), contentVersion: contentHash(content), content };
}

/** Pure: a Football Draft day, as the seed script made them: the leagues take turns by the day's number. */
export function draftDay(day: string, release: string, leagueIds: readonly string[], seed: string): MadeDay {
  if (leagueIds.length === 0) throw new Error('The draft pack has no leagues');
  const number = draftCalendar.dayNumber(day);
  const index = number - 1;
  const content = { release, leagueId: leagueIds[index % leagueIds.length]!, era: 'all', formation: '4-3-3', seed };
  const contentVersion = (createHash('sha256').update(`${release}|${index}`).digest().readUInt32BE(0) % 4_294_967_295) + 1;
  return { day, number, contentVersion, content };
}

/**
 * Pure: the statement that stores one day. The content goes in as the object itself: the driver writes a jsonb
 * parameter as JSON, so a string here would be stored as a JSON string, which the day tables refuse.
 */
export function insertOf(table: string, column: string, r: MadeDay): { text: string; params: unknown[] } {
  const columns = [[column, r.content] as const, ...Object.entries(r.apart ?? {})];
  return {
    text: `INSERT INTO public.${table} (day, number, content_version, ${columns.map(([c]) => c).join(', ')}) VALUES ($1::date, $2, $3, ${columns.map((_, i) => `$${i + 4}::jsonb`).join(', ')}) ON CONFLICT (day) DO NOTHING RETURNING day::text AS day`,
    params: [r.day, r.number, r.contentVersion, ...columns.map(([, value]) => value)],
  };
}

export async function policy(db: Db, key: string): Promise<unknown> {
  const [row] = await db<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${key} FOR SHARE`;
  return row?.value;
}

const SCHEDULE = 'schedule';

/** Games whose stored days HQ can change: those it draws, and those of harness.days.own.ts. */
type StoredGame = DrawnGame | 'pistas' | 'darts501';
const RUNS: Partial<Record<StoredGame, readonly string[]>> = {
  pistas: ['pistas_runs'], darts501: ['darts501_runs'],
  'shared-player': ['shared_player_runs'], conexiones: ['conexiones_runs'], buscaminas: ['buscaminas_runs'], tenable: ['tenable_runs'], 'dato-falso': ['dato_falso_runs'], 'football-race': ['football_race_runs'],
  codenames: ['codenames_runs'], draft: ['draft_runs_budget', 'draft_runs_classic', 'draft_runs_knowledge'], ...byNewGame((g) => [g.runs]),
};
/** The days from `from` on that somebody has played. */
export async function playedDays(tx: Db, game: StoredGame, from: string, to: string = '9999-12-31'): Promise<Set<string>> {
  // One of the older dailies: a play is written down under the name of its game, by some apps only when it is over.
  if (game === 'card-detective') return new Set((await tx<Array<{ day: string }>>`
    SELECT challenge_day::text AS day FROM daily_challenge_attempts WHERE challenge_type = 'cardDetective' AND challenge_day BETWEEN ${from}::date AND ${to}::date
    UNION SELECT challenge_day::text FROM daily_challenge_completions WHERE challenge_type = 'cardDetective' AND challenge_day BETWEEN ${from}::date AND ${to}::date`).map((r) => r.day));
  const tables = RUNS[game] ?? [];
  if (tables.length === 0) return new Set();
  return new Set((await tx.unsafe<Array<{ day: string }>>(tables.map((t) => `SELECT day::text AS day FROM public.${t} WHERE day BETWEEN $1::date AND $2::date`).join(' UNION '), [from, to])).map((r) => r.day));
}
/** Asked while the day's row is held FOR UPDATE: a start takes that row FOR SHARE before it writes its run (daily.service.ts), so none slips in between. */
export const PLAYED = 'somebody has played it already';
export const played = async (tx: Db, game: StoredGame, day: string): Promise<string | undefined> => ((await playedDays(tx, game, day, day)).size ? PLAYED : undefined);

/** The lock of the game's own seed scripts (Name Chain, Football Race), so a hand seed and this never interleave. */
export const lockOf = (game: DrawnGame): string => makerOf(game)?.lock ?? (game === 'name-chain' ? WORDGAMES_CONTENT_LOCK : game === 'football-race' ? FOOTBALL_RACE_CONTENT_LOCK : 'harness.days.drawn.draft');
/** How long one statement under that lock may take: the checks of these three games wait for it too (harness.days.readers.ts). */
export const longestOf = (game: StoredGame): string => (['football-race', 'codenames', 'draft'].includes(game) ? '10s' : '30s');

/** The switches and the missing days with the country some lean towards, read under the game's lock. Null: HQ does not store this game, or no day is missing. */
async function missingNow(tx: Db, game: DrawnGame, now: Date): Promise<{ days: string[]; leans: Leans } | null> {
  const def = DRAWN_GAMES[game];
  await tx`SET LOCAL lock_timeout = '5s'`;
  await tx`SELECT set_config('statement_timeout', ${longestOf(game)}, true)`;
  await tx`SELECT pg_advisory_xact_lock(hashtext(${lockOf(game)}))`;
  // The switch is read under a lock held to the end: once it reads "off" to an owner, nothing is stored after it.
  if ((await policy(tx, `days.${game}.store`)) !== true) return null;
  await makerOf(game)?.before?.(tx);
  const wanted = Number(await policy(tx, `days.${game}.ahead`));
  const ahead = Number.isFinite(wanted) && wanted >= 0 ? Math.min(90, Math.trunc(wanted)) : def.ahead;
  // Codenames starts on its word boards' first day, and a new game on its own, so HQ can fill them before it.
  const starts = game === 'codenames' ? CODENAMES_WORDS_START : makerOf(game)?.starts ?? '';
  const day = todayOf(game, now);
  const today = day < starts ? starts : day;
  const stored = new Set((await tx.unsafe<Array<{ day: string }>>(`SELECT day::text AS day FROM public.${def.table} WHERE day >= $1::date`, [today])).map((r) => r.day));
  return withWishes(tx, game, def.table, today, missingDays(today, ahead, stored, def.calendar.LAST_DAY), stored, def.calendar.LAST_DAY);
}

/** Stores the days that have no row yet and says so in the log. Returns those it added. */
async function store(tx: Db, game: DrawnGame, column: string, rows: readonly MadeDay[], by: string, now: Date): Promise<string[]> {
  const def = DRAWN_GAMES[game];
  const added: string[] = [];
  for (const r of rows) {
    const q = insertOf(def.table, column, r);
    const out = await tx.unsafe<Array<{ day: string }>>(q.text, q.params as never[]);
    if (!out.length) continue;
    added.push(r.day);
    await makerOf(game)?.stored?.(tx, r);
    if (r.weak) await noteWeak(tx, game, r.day, r.contentVersion, r.weak);
  }
  const maker = makerOf(game);
  const today = todayOf(game, now);
  await markPlain(tx, game, rows.filter((r) => r.plain && added.includes(r.day)).map((r) => r.day));
  await bringForward(tx, game, def.table, today, added, { ...(maker?.unfit && { unfit: () => maker.unfit!(tx, today) }), ...(maker?.moved && { moved: (from: string, to: string) => maker.moved!(tx, from, to) }) });
  if (added.length) {
    const span = added.length === 1 ? added[0]! : `${added[0]} to ${added[added.length - 1]}`;
    await tx`INSERT INTO harness.events (type, level, data, message) VALUES ('day_build', 'info',
      ${tx.json({ game, built: rows.filter(r => added.includes(r.day)).map(r => ({ day: r.day, version: String(r.contentVersion) })) })}, ${`${def.label}: HQ drew ${added.length} day${added.length === 1 ? '' : 's'} (${span}), asked by ${by}`.slice(0, 1000)})`;
  }
  return added;
}

const HOUR_MS = 3_600_000;
/** Until when the schedule leaves a maker alone: every try reads the facts of thousands of footballers. */
const restsUntil = new Map<DrawnGame, number>();
const making = new Set<DrawnGame>();

/**
 * A game made from the facts. Working days out takes seconds, so no transaction is open meanwhile: what to do is read
 * under the lock, the days are made without it, and whatever is still missing then is stored (or given to the judge).
 */
async function buildMade(game: keyof typeof MAKERS, by: string, now: Date): Promise<string[]> {
  const maker: DayMaker = MAKERS[game];
  const judging = async (tx: Db) => (await policy(tx, `days.${game}.judge`)) !== false;
  const plan = await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    const missing = await missingNow(tx, game, now);
    if (missing === null) await abandon(tx, game);
    if (!missing?.days.length) return { added: [] as string[], make: null };
    const today = todayOf(game, now);
    // A day somebody asked for says so when it gets one that is not about their country.
    const spare = async (days: readonly string[], empty: boolean) => {
      const came = await bringSpares(tx, game, maker, days, today, (first) => playedDays(tx, game, first), empty);
      await markPlain(tx, game, came.map((x) => x.day));
      return came;
    };
    if (!(await judging(tx))) return { added: [], make: { ...missing, avoid: await turnedDown(tx, game, maker), kept: new Map(), seen: '' } };
    let early: string[] = [];
    const next = await nextStep(tx, game, maker, missing.days, today, { spare, storeFirst: async (rows) => { early = await store(tx, game, maker.column, rows, by, now); } });
    const added = [...early, ...await store(tx, game, maker.column, next.store, by, now)].sort();
    // Players are there tomorrow: whatever holds the judge or the maker up, a day that waits further away comes now.
    const near = missing.days.filter((d) => d <= addDays(today, 1));
    const had = near.length ? new Set((await tx.unsafe<Array<{ day: string }>>(`SELECT day::text AS day FROM public.${maker.table} WHERE day = ANY($1::date[])`, [near as never])).map((r) => r.day)) : new Set<string>();
    const came = await spare(near.filter((d) => !had.has(d)).sort(), true);
    for (const x of came) await sayBrought(tx, maker, x);
    const brought = came.map((x) => x.day);
    // What is missing now is another list than the one just read: the next round makes it.
    return { added: [...added, ...brought], make: brought.length ? null : next.make && { ...missing, ...next.make } };
  }) as { added: string[]; make: ({ days: string[]; leans: Leans } & NonNullable<NextStep['make']>) | null };
  if (!plan.make || making.has(game) || (by === SCHEDULE && now.getTime() < (restsUntil.get(game) ?? 0))) return plan.added;

  const today = todayOf(game, now);
  const round = plan.make.days.slice(0, DAYS_PER_ROUND);
  making.add(game);
  try {
    const leanOf = (day: string) => codeOf(plan.make!.leans.get(day));
    // What stayed of a day that was made for another country, or for nobody, does not stay in it.
    const kept = new Map([...plan.make.kept].filter(([day, k]) => (k.row.lean ?? '') === leanOf(day)));
    const made = (await maker.rows(sql, round, today, undefined, plan.make.avoid, kept, plan.make.leans)).map((r) => (leanOf(r.day) ? { ...r, lean: leanOf(r.day) } : r));
    if (made.length < round.length) {
      // Until the game's next day begins: 00:00 in Buenos Aires, or by the game's own clock.
      restsUntil.set(game, Date.parse(`${addDays(today, 1)}T${maker.today ? '00' : '03'}:00:00Z`));
      logger.warn({ game, made: made.length, wanted: round.length }, 'Not enough good content left to make every missing day');
    }
    if (made.length === 0) return [];
    const puzzles = await maker.items(sql, made);
    return await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      const next = await missingNow(tx, game, now);
      const missing = new Set(next?.days);
      // Somebody stored days meanwhile: these were made without knowing them, so they could ask the same. The next round makes new ones.
      if (made.some((r) => !missing.has(r.day))) return [];
      const spoilt = await maker.spoilt?.(tx, made);
      // Given to a wish while it was made: the next round makes it about that country.
      const good = (r: MadeDay) => !spoilt?.has(r.day) && (r.lean ?? '') === codeOf(next?.leans.get(r.day));
      const items = puzzles.filter((_, i) => good(made[i]!));
      const rows = made.filter(good);
      if (rows.length === 0) return [];
      if (!(await judging(tx))) return store(tx, game, maker.column, rows, by, now);
      return store(tx, game, maker.column, await handToJudge(tx, game, today, rows, items, { kept, seen: plan.make!.seen }), by, now);
    }) as string[];
  } catch (err) {
    restsUntil.set(game, now.getTime() + 3 * HOUR_MS);
    throw err;
  } finally {
    making.delete(game);
  }
}

/** Adds the missing days of one game. Returns the days it stored. One build at a time per game; a stored day is never changed. */
async function build(game: DrawnGame, by: string, now: Date = new Date()): Promise<string[]> {
  // A board is not stored in one step: it is reserved, checked against live matches and only then published.
  if (game === 'grid-daily') {
    const days = await buildGridDays(by, now);
    // The countries' boards after the world's: what goes wrong with them takes no day from everybody.
    await buildCountryGridDays(by, now).catch((err: unknown) => logger.error({ err }, 'Days of the countries could not be made for the daily Tic Tac Toe'));
    return days;
  }
  if (game === 'shared-player') {
    const days = await buildMade(game, by, now);
    await buildCountryPairs(by, now).catch((err: unknown) => logger.error({ err }, 'Pairs of the countries could not be made for Played for Both'));
    return days;
  }
  if (game === 'tenable') {
    const days = await buildMade(game, by, now);
    await buildCountryTop10(by, now).catch((err: unknown) => logger.error({ err }, 'Days of the countries could not be made for Top 10'));
    return days;
  }
  if (Object.hasOwn(MAKERS, game)) return buildMade(game as keyof typeof MAKERS, by, now);
  const days = await buildDrawn(game, by, now);
  if (game === 'football-race') await buildCountryRaces(by, now).catch((err: unknown) => logger.error({ err }, 'Days of the countries could not be made for Horserace'));
  return days;
}

/** A game whose days are drawn at random out of what is stored already. */
async function buildDrawn(game: DrawnGame, by: string, now: Date): Promise<string[]> {
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    const missing = await missingNow(tx, game, now);
    if (!missing) return [];
    const { days, leans } = missing;
    if (days.length === 0) {
      // New days first: a word list that cannot be added must never hold them up.
      if (game === 'codenames') await addCodenamesLanguages(tx, now);
      return [];
    }

    let rows: MadeDay[];
    let payload: string;
    if (game === 'name-chain') {
      payload = 'chain';
      // With no list of footballers at all there is nothing to draw from: no day.
      const release = await playersList(tx, await listOf(tx, 'name-chain'));
      if (!release) return [];
      rows = days.map((day) => nameChainDay(day, release, randomInt(0, 0x1_0000_0000)));
    } else if (game === 'football-race') {
      payload = 'race';
      rows = await raceRows(tx, days.slice(0, RACE_DAYS_PER_ROUND), () => randomInt(0, 0x1_0000_0000), new Map([...leans].map(([day, place]) => [day, place.nations])));
    } else if (game === 'codenames') {
      payload = 'boards';
      const decks = await loadDecks(tx);
      const stored = await tx<Array<{ boards: unknown }>>`SELECT boards FROM codenames_word_days ORDER BY day DESC LIMIT 10`;
      // Newest first: a word or a clue of the last days rests before it comes back.
      const recent = stored.flatMap((r) => { const b = wordBoardsSchema.safeParse(r.boards); return b.success ? [b.data] : []; });
      rows = [];
      for (const day of days.slice(0, CODENAMES_DAYS_PER_ROUND)) {
        const boards = await dealBoards(decks, recent);
        if (!boards) throw new Error('The English Codenames word list deals no daily board');
        recent.unshift(boards);
        rows.push({ day, number: codenamesWordsCalendar.dayNumber(day), contentVersion: boardsVersion(boards), content: boards });
      }
    } else {
      payload = 'setup';
      const [pack] = await tx<Array<{ release: string; pack: unknown }>>`SELECT release, pack FROM draft_packs WHERE active ORDER BY release DESC LIMIT 1`;
      if (!pack) throw new Error('Football Draft has no active player pack');
      const leagues = draftPackSchema.parse(pack.pack).leagues.map((l) => l.id);
      rows = days.map((day) => draftDay(day, pack.release, leagues, randomBytes(16).toString('hex')));
    }

    return store(tx, game, payload, rows, by, now);
  }) as Promise<string[]>;
}

/** Dealing 12 languages takes real work: a round deals at most this many days, and the next round the rest. */
const CODENAMES_DAYS_PER_ROUND = 10;

/** A language whose word list arrived later joins the days nobody can have opened yet (from the day after tomorrow). */
async function addCodenamesLanguages(tx: Db, now: Date): Promise<void> {
  const from = addDays(releaseDay(now), 2);
  // Left out before the limit: days that never get the language would take the turn of those that do.
  const gone = [...(await playedDays(tx, 'codenames', from))];
  // Only days that lack a language are read: a day's boards are about 70 KB and this runs every round.
  const rows = await tx<Array<{ day: string; version: string; boards: unknown }>>`
    SELECT day::text AS day, content_version::text AS version, boards FROM codenames_word_days
    WHERE day >= ${from}::date AND day <> ALL(${tx.array(gone)}::date[]) AND NOT boards ?& ARRAY(
      SELECT substr(t, 6) FROM room_pool, unnest(tags) AS t WHERE game = 'codenames' AND enabled AND t LIKE 'word-%'
      GROUP BY 1 HAVING count(*) >= ${WORDS_BOARD.size})
    ORDER BY day LIMIT ${CODENAMES_DAYS_PER_ROUND}`;
  if (rows.length === 0) return;
  const decks = await loadDecks(tx);
  // The days before these, newest first: a new board avoids their words and clues too.
  const before = await tx<Array<{ boards: unknown }>>`SELECT boards FROM codenames_word_days WHERE day < ${rows[0].day}::date ORDER BY day DESC LIMIT 10`;
  const recent = before.flatMap((r) => wordBoardsSchema.safeParse(r.boards).data ?? []);
  for (const row of rows) {
    const boards = wordBoardsSchema.safeParse(row.boards);
    if (!boards.success) continue;
    const next = await addLanguages(boards.data, decks, recent);
    if (next === boards.data) { recent.unshift(next); continue; }
    // Dealing takes a while: what is true of the day is asked again once its row is held.
    const [held] = await tx`SELECT 1 FROM codenames_word_days WHERE day = ${row.day} AND content_version = ${row.version}::bigint FOR UPDATE`;
    if (!held || (await played(tx, 'codenames', row.day))) { recent.unshift(boards.data); continue; }
    recent.unshift(next);
    const version = boardsVersion(next);
    await tx`UPDATE codenames_word_days SET boards = ${tx.json(next as never)}, content_version = ${version} WHERE day = ${row.day}`;
    // Its other boards are as old as before, so it stays behind days.readers.stored (harness.days.readers.ts).
    await tx`UPDATE harness.day_reads SET stored_as = ${version} WHERE game = 'codenames' AND day = ${row.day} AND stored_as = ${row.version}::bigint`;
  }
}

export const drawnDays = {
  build,

  /** The loop's round: every drawn game. One game failing does not stop the other. */
  async runDue(): Promise<void> {
    for (const game of Object.keys(DRAWN_GAMES) as DrawnGame[]) {
      try {
        const added = await build(game, SCHEDULE);
        if (added.length) logger.info({ game, added: added.length }, 'Drawn days stored');
      } catch (err) {
        logger.warn({ err, game }, 'Drawn days round skipped');
      }
    }
    // Last: a day waits half an hour for a new list anyway, and no game waits for this note.
    await noteLists().catch((err: unknown) => logger.warn({ err }, 'The lists of footballers could not be looked at'));
  },
};
