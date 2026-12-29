import { createHash, randomBytes, randomInt } from 'node:crypto';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { releaseDay } from '../buscaminas/buscaminas.days.js';
import { boardsVersion, loadDecks, wordBoardsSchema, type WordBoards } from '../codenames/codenames.word-days.js';
import { dealDaily, swapWords } from '../codenames/codenames.words.js';
import { draftDaySetupSchema, draftPacks, type DraftDaySetup } from '../draft/draft.content.js';
import type { DraftPack } from '../draft/draft.universe.js';
import { dayRaceSchema, type DayRace } from '../football-race/football-race.types.js';
import type { RoomLocale } from '../room/room.types.js';
import { raceTournamentDataSchema } from '../room/games/football-race/football-race.rules.js';
import { BOARD_LANGUAGES, boardFaults, boardText, draftFaults, knownPeople, raceFaults } from './harness.days.checks.js';
import { DRAWN_GAMES, lockOf, PLAYED, playedDays, policy } from './harness.days.drawn.js';
import { daysApart, type JudgedItem } from './harness.days.facts.js';
import { abandon, AGENT, answerOn, handToJudge, openReadingId, type Said } from './harness.days.judge.js';
import { BIG_NATIONS, foursomeKey, nextTo, RACE_REST, raceDay, raceFacts, tiredNations } from './harness.days.race.js';
import { besidesOf, firstOpenDay, georgiaDay, heldDays, loadDays, type Plan, type PlannedDay, versionsOf } from './harness.days.remake.js';

// Football Race, Codenames and Football Draft store their days weeks ahead, so the calendar never runs empty. Here each stored
// day is checked before its players get it, and a bad one can be made again (its old self stays in harness.replaced_days).
//
//   code       decides Football Race and Football Draft, and the form of a Codenames board (harness.days.checks.ts).
//   Day Judge  reads what is left of Codenames, one language's board at a time: whether the clues lead to their words and to
//              no other.
//   second     an AI of another maker reads the boards the Day Judge did not like, without knowing that. Only what both call
//              bad is changed. None of his accounts free: the day waits for him and stays as it is.
//
// A stored day is changed only with days.readers.replace, never today or tomorrow, never once somebody has played it, and for
// Codenames only when the Day Judge has read the new board and called it good: until then the new board waits beside the old one
// (`made`). Two new boards that were not good either, and a person is asked, unless both readers only named a word of the
// other side that tempts: that is a note.
//
// What is known of each day is in harness.day_reads. `stored_as` there: the version a day had before this began (a language
// added later moves it along). As long as it has that one it is looked at, and changed, only with days.readers.stored.

type Db = typeof sql;
export type ReadGame = 'football-race' | 'codenames' | 'draft';
export const READ_GAMES: readonly ReadGame[] = ['football-race', 'codenames', 'draft'];
const COLUMN: Record<ReadGame, string> = { 'football-race': 'race', codenames: 'boards', draft: 'setup' };

/** A reader's word, with the model that gave it. */
type Word = Said & { model?: string };
/**
 * `print`: of all that was read, so a word counts only for that very content. `by`: the rules, and the player pack, code checked it
 * with. `hard`: a fault code found. `second`: the other maker's word. `silent`: readings in a row that brought no word of it. `calls`:
 * calls to an AI made for this very board. `made`: the board that may take its place, `tries`: how many there were, `stuck`: none could be dealt.
 */
export interface Part { part: string; print: string; by?: string; said?: Word; second?: Word; hard?: true; silent?: number; calls?: number; tries?: number; stuck?: true; made?: { board: object; print: string; said?: Word; calls?: number } }
type State = 'old' | 'reading' | 'second' | 'good' | 'again' | 'unread' | 'person' | 'late';
interface DayRow { day: string; version: string; state: State | null; read: string | null; before: boolean; parts: Part[] | null; resting: boolean; undone: boolean; beside: boolean }

/** Days ahead of today that are looked at: the furthest any of the three may be asked to store. */
const AHEAD = 90;
/** Boards a reader gets in one call, and days looked into in one round. */
const BOARDS_A_CALL = 4;
const DAYS_A_ROUND: Record<ReadGame, number> = { 'football-race': 10, codenames: 3, draft: 20 };
/** New boards for one bad one, when days.readers.tries does not say otherwise; one that code found a fault in gets this many in any case. */
const MOST_TRIES = 2;
/** All that is wrong with a board is a word of the other side that tempts. */
const onlyTempts = (s: Said) => !s.doubt && s.reasons.length > 0 && s.reasons.every((r) => r === 'trap word');
const REST_HOURS = 3;
/** After so many readings without a word of it a board rests for a day, so it does not hold up the others. */
const MOST_SILENT = 3;
/** Asked for one call, a worker makes up to this many. */
const CALLS_A_JOB = 3;
/** And never more than this many for one board. */
const CALLS_A_BOARD = 6;
/** The leagues of Football Draft take turns: the last day of each is always among so many days back. */
const LEAGUES_BACK = 60;
/** How far back a day is compared (a race six days, a draft day to the last one of its league): when one of these changed, a good day is checked again. */
const DAYS_BESIDE: Partial<Record<ReadGame, number>> = { 'football-race': 14, draft: LEAGUES_BACK };
export const PLAN_MARK = 'reader:';
/** Raised when the rules of harness.days.checks.ts change: days found good by older ones are checked again. */
const RULES = '1';

/** The two readers of Codenames. Each has a reading of his own in harness.day_readings, so one that waits for an account does not stop the other. */
interface Lane { key: string; agent: string; second: boolean }
const LANES: readonly Lane[] = [{ key: 'codenames', agent: AGENT, second: false }, { key: 'codenames/second', agent: 'day-judge-second', second: true }];
/** The worker writes down what it can do every few minutes (quizball-agents, worker.ts). One of before Codenames fails these jobs. */
const SKILL = 'day_judge:codenames';

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
/** jsonb does not keep the order of keys. */
const sorted = (v: unknown): unknown => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)])) : v);
/** Of a part and its content: the same words in another language are another board. */
const printOf = (part: string, content: unknown) => createHash('sha256').update(JSON.stringify([part, sorted(content)])).digest('hex').slice(0, 32);
const isBad = (s: Said) => s.verdict === 'weak' || !!s.doubt;
const byCode = (faults: readonly string[]): Said => ({ id: '', verdict: faults.length ? 'weak' : 'good', reasons: [], right: null, doubt: '', why: faults.length ? `Found by code: ${faults.join('; ')}` : 'Checked by code' });
const makerOfModel = (model: string | undefined | null): 'claude' | 'gpt' | null => (model?.startsWith('claude-') ? 'claude' : model?.startsWith('gpt-') ? 'gpt' : null);
/** Pure: two known makers, and not the same. */
export const independent = (a: string | undefined | null, b: string | undefined | null): boolean => { const [x, y] = [makerOfModel(a), makerOfModel(b)]; return !!x && !!y && x !== y; };

/**
 * Pure: what a part needs next. read, second, check (its new board): a reader's word. make: another board. ready: a new board that
 * was read and is good. stuck: bad, and nothing better was found.
 */
export function stageOf(p: Part, tries: number): 'read' | 'second' | 'fine' | 'make' | 'check' | 'ready' | 'stuck' {
  if (!p.hard) {
    if (!p.said) return 'read';
    if (!isBad(p.said)) return 'fine';
    if (!p.second || !independent(p.said.model, p.second.model)) return 'second';
    if (!isBad(p.second)) return 'fine';
  }
  if (p.made && !p.made.said) return 'check';
  // More is asked of a new board than of one that is there already.
  if (p.made?.said?.verdict === 'good' && !p.made.said.doubt) return 'ready';
  return !p.stuck && (p.tries ?? 0) < (p.hard ? Math.max(tries, MOST_TRIES) : tries) ? 'make' : 'stuck';
}

/** The parts that are bad, each with the words that spoil it, where a reader named them. */
type Bad = ReadonlyMap<string, readonly string[]>;

/** What code says of the days of one game, and how a bad one is made again. It remembers what it made, so days in a row fit together. */
interface Checker {
  by: string;
  /** `text`: what the readers get. `whole`: all of it. */
  parts(day: string, content: unknown): Array<{ part: string; faults: string[]; text: string; whole: unknown }>;
  /** Null: nothing without a fault was found. */
  again(day: string, content: unknown, bad: Bad): Promise<{ content: object; version: number } | null>;
}

async function raceChecker(db: Db, days: readonly string[]): Promise<Checker> {
  const facts = await raceFacts(db);
  const raced = [...(facts?.raced ?? [])];
  const used = new Set(raced.map((r) => foursomeKey(r.racers)));
  // A stored race can be of an older release than the one new races are dealt from.
  const older = await db<Array<{ payload: unknown }>>`
    SELECT payload FROM football_race_tournaments WHERE release <> ${facts?.tournaments[0]?.release ?? ''} AND (release, tournament) IN (
      SELECT race->'data'->>'release', race->'data'->'tournament'->>'id' FROM football_race_days WHERE day = ANY(${db.array([...days])}::date[]))`;
  const records = [...(facts?.tournaments ?? []), ...older.flatMap((r) => { const p = raceTournamentDataSchema.safeParse(r.payload); return p.success ? [p.data] : []; })];
  const faultsOf = (day: string, race: DayRace) => {
    const mine = records.find((t) => t.release === race.data.release && t.tournament.id === race.data.tournament.id);
    return [...raceFaults(day, race, raced, mine), ...(mine ? [] : ['Its numbers are not in our records'])];
  };
  const read = (content: unknown) => dayRaceSchema.safeParse(content).data;
  return {
    by: RULES,
    parts(day, content) {
      const race = read(content);
      return [{ part: 'race', whole: content, faults: race ? faultsOf(day, race) : ['It cannot be read'], text: race ? `${race.data.tournament.label.en}: ${race.racers.join(', ')}` : '' }];
    },
    async again(day) {
      if (!facts) return null;
      const others = raced.filter((r) => r.day !== day);
      const tired = tiredNations(day, others);
      // Also those that would make a day after it bad: that one stays as it is when it can.
      const ahead = others.filter((r) => r.day > day && daysApart(day, r.day) < RACE_REST.days);
      const spoils = (nation: string) => ahead.some((r) => r.racers.includes(nation) && !tiredNations(r.day, others).has(nation) && tiredNations(r.day, [...others, { day, racers: [nation] }]).has(nation));
      const careful = new Set([...tired, ...ahead.flatMap((r) => r.racers).filter(spoils)]);
      const beside = nextTo(day, others);
      // Each wish is given up when a dozen deals do not meet it: later days left alone, then other nations than the day before and after.
      const wishes = [[careful, beside], [tired, beside], [careful, new Set<string>()], [tired, new Set<string>()]].flatMap((w) => Array<Array<Set<string>>>(12).fill(w));
      let best: Awaited<ReturnType<typeof raceDay>> = null;
      // Two big nations as in every race, or one when no deal has two.
      for (const [resting, lately] of wishes) {
        const row = await raceDay(day, facts.tournaments, used, randomInt(0, 0x1_0000_0000), [], lately, resting);
        if (!row || faultsOf(day, row.content).length) continue;
        best ??= row;
        if (row.content.racers.filter((r) => BIG_NATIONS.has(r)).length >= 2) { best = row; break; }
      }
      if (!best) return null;
      used.add(foursomeKey(best.content.racers));
      raced.splice(0, raced.length, ...others, { day, racers: best.content.racers });
      return { content: best.content, version: best.contentVersion };
    },
  };
}

const DRAFT_SEEDS = 300;
const knownOf = new Map<string, ReadonlySet<string>>();
async function draftKnown(db: Db) {
  const [active] = await db<Array<{ release: string }>>`SELECT release FROM draft_packs WHERE active ORDER BY release DESC LIMIT 1`;
  if (!active) throw new Error('Football Draft has no active player pack');
  const { release } = active;
  if (!knownOf.has(release)) {
    const [row] = await db<Array<{ pack: DraftPack }>>`SELECT pack FROM draft_packs WHERE release = ${release}`;
    knownOf.clear();
    knownOf.set(release, knownPeople(row!.pack));
  }
  return { release, known: knownOf.get(release)!, u: await draftPacks.get(release) };
}
const draftBy = (release: string) => `${RULES}:${release}`;
async function draftChecker(db: Db, first: string): Promise<Checker> {
  const { release, known, u } = await draftKnown(db);
  const days = new Map((await db<Array<{ day: string; setup: unknown }>>`SELECT day::text AS day, setup FROM draft_days WHERE day >= ${addDays(first, -LEAGUES_BACK)}::date ORDER BY day`).flatMap((r) => { const s = draftDaySetupSchema.safeParse(r.setup); return s.success ? [[r.day, s.data] as const] : []; }));
  const around = (day: string) => {
    const mine = days.get(day);
    const lastSame = [...days].filter(([d, s]) => d < day && s.leagueId === mine?.leagueId).at(-1)?.[1];
    return { release, known, before: days.get(addDays(day, -1)), lastSame };
  };
  return {
    by: draftBy(release),
    parts(day, content) {
      const setup = draftDaySetupSchema.safeParse(content);
      return [{ part: 'draft', whole: content, faults: setup.success ? draftFaults(u, setup.data, around(day)) : ['It cannot be read'], text: setup.success ? `${setup.data.leagueId}, ${setup.data.era}, ${setup.data.formation}, ${setup.data.seed}` : '' }];
    },
    async again(day, content) {
      const old = draftDaySetupSchema.safeParse(content).data;
      if (!old) return null;
      // Its own league first; the others when that one is the day before's, or has nothing.
      const leagues = [old.leagueId, ...u.leagues.map((l) => l.id).filter((id) => id !== old.leagueId && id !== days.get(addDays(day, 1))?.leagueId)];
      for (const leagueId of leagues) {
        for (let i = 0; i < DRAFT_SEEDS; i += 1) {
          const setup: DraftDaySetup = { ...old, release, leagueId, seed: randomBytes(16).toString('hex') };
          days.set(day, setup);
          if (draftFaults(u, setup, around(day)).length) continue;
          return { content: setup, version: (createHash('sha256').update(JSON.stringify([release, leagueId, setup.seed])).digest().readUInt32BE(0) % 4_294_967_295) + 1 };
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      days.set(day, old);
      return null;
    },
  };
}

/** How many days on each side a new board looks at, to bring other words. */
const BOARDS_AROUND = 6;
async function boardChecker(db: Db, days: readonly string[]): Promise<Checker> {
  const boards = new Map<string, WordBoards>();
  let decks: Awaited<ReturnType<typeof loadDecks>> | undefined;
  const near = async (day: string) => {
    if (boards.size === 0) {
      for (const r of await db<Array<{ day: string; boards: unknown }>>`SELECT day::text AS day, boards FROM codenames_word_days WHERE day BETWEEN ${addDays(days[0]!, -BOARDS_AROUND)}::date AND ${addDays(days.at(-1)!, BOARDS_AROUND)}::date`) {
        const b = wordBoardsSchema.safeParse(r.boards);
        if (b.success) boards.set(r.day, b.data);
      }
    }
    return [...boards].filter(([d]) => d !== day && Math.abs(daysApart(d, day)) <= BOARDS_AROUND).sort(([a], [b]) => Math.abs(daysApart(a, day)) - Math.abs(daysApart(b, day))).map(([, b]) => b);
  };
  return {
    by: RULES,
    parts(_day, content) {
      const all = wordBoardsSchema.safeParse(content).data;
      if (!all) return [{ part: 'en', whole: content, faults: ['It cannot be read'], text: '' }];
      // HQ shows the languages a day has in this order; one that is missing comes after them.
      const langs = [...BOARD_LANGUAGES].sort((a, b) => Number(!all[a]) - Number(!all[b]));
      return langs.map((lang) => ({ part: lang, whole: (content as Record<string, unknown>)[lang], faults: boardFaults(lang, all), text: all[lang] ? boardText(lang, all[lang]) : '' }));
    },
    async again(day, content, bad) {
      const old = wordBoardsSchema.safeParse(content).data;
      if (!old) return null;
      decks ??= await loadDecks(db);
      const others = await near(day);
      const next: WordBoards = { ...old };
      const random = () => randomInt(0, 0x100000000) / 0x100000000;
      for (const [part, out] of bad) {
        const lang = part as RoomLocale;
        const deck = decks.get(lang) ?? [];
        // The board that is thrown out comes first, so its words rest longest.
        const recent = [old[lang] ?? [], ...others.map((b) => b[lang] ?? [])].flat();
        // Only the words that spoil it leave when they are named: the rest of the board was read and is fine.
        const board = (old[lang] && swapWords(deck, old[lang], out, random, recent)) ?? dealDaily(deck, random, recent);
        if (!board) return null;
        next[lang] = board as WordBoards['en'];
        if (boardFaults(lang, next).length) return null;
        await new Promise((resolve) => setImmediate(resolve));
      }
      boards.set(day, next);
      return { content: wordBoardsSchema.parse(next), version: boardsVersion(next) };
    },
  };
}
const checkerOf = (game: ReadGame, db: Db, days: readonly string[]): Promise<Checker> => (game === 'football-race' ? raceChecker(db, days) : game === 'draft' ? draftChecker(db, days[0]!) : boardChecker(db, days));

interface Stored { day: string; number: number; version: string; content: object }
// Table and column come from the fixed lists above.
const contentOf = (db: Db, game: ReadGame, days: readonly string[]): Promise<Stored[]> =>
  db.unsafe<Stored[]>(`SELECT day::text AS day, number, content_version::text AS version, ${COLUMN[game]} AS content FROM public.${DRAWN_GAMES[game].table} WHERE day = ANY($1::date[]) ORDER BY day`, [[...days]]);

const plannedDay = (s: Stored, made: { content: object; version: number }, texts: { before: string; after: string }): PlannedDay => ({
  day: s.day, before: { number: s.number, version: s.version, content: s.content, apart: null }, after: { day: s.day, number: s.number, contentVersion: made.version, content: made.content },
  items: { before: [{ key: s.day, text: texts.before }], after: [{ key: s.day, text: texts.after }] }, state: 'good',
});
const newPlan = (game: ReadGame, now: Date, days: PlannedDay[]): Plan => ({ id: `${PLAN_MARK}${game}-${now.toISOString().slice(0, 19)}-${randomBytes(3).toString('hex')}`, game, madeAt: now.toISOString(), rooms: '', days, left: [] });

export interface BadDay { day: string; faults: Array<{ part: string; why: string }> }
/** Reads only: the stored Football Race and Football Draft days code finds bad, nearest first, and each made again (scripts/remake-days.ts --bad; loadDays and undoPlan do the rest). */
export async function planBadDays(game: Exclude<ReadGame, 'codenames'>, { from, to, now = new Date() }: { from: string; to: string; now?: Date }): Promise<{ plan: Plan; bad: BadDay[]; read: number; skipped: Map<string, string> }> {
  if (from < firstOpenDay(now)) throw new Error(`Only days from ${firstOpenDay(now)} on: today and tomorrow stay as they are`);
  const span = Array.from({ length: Math.max(0, daysApart(from, to) + 1) }, (_, i) => addDays(from, i));
  const stored = span.length ? await contentOf(sql, game, span) : [];
  const skipped = await heldDays(sql, game, stored.map((s) => s.day));
  for (const s of stored) if (await putBack(sql, game, s.day, s.version)) skipped.set(s.day, PUT_BACK);
  const plan = newPlan(game, now, []);
  const bad: BadDay[] = [];
  if (stored.length === 0) return { plan, bad, read: 0, skipped };
  // Loaded nearest first, each day stands beside those planned before it: when one of them did not go in, the next is refused.
  const versions = await versionsOf(sql, game);
  const checker = await checkerOf(game, sql, span);
  for (const s of stored) {
    const parts = checker.parts(s.day, s.content);
    const faults = parts.flatMap((p) => (p.faults.length ? [{ part: p.part, why: p.faults.join('; ') }] : []));
    if (faults.length === 0) continue;
    bad.push({ day: s.day, faults });
    if (skipped.has(s.day)) continue;
    const made = await checker.again(s.day, s.content, new Map(faults.map((f) => [f.part, []])));
    if (!made) { plan.left.push(s.day); continue; }
    const text = (all: typeof parts) => all.map((p) => p.text).join(' || ');
    plan.days.push({ ...plannedDay(s, made, { before: text(parts), after: text(checker.parts(s.day, made.content)) }), beside: besidesOf(versions, s.day) });
    versions.set(s.day, String(made.version));
  }
  return { plan, bad, read: stored.length, skipped };
}

const PUT_BACK = 'a person put it back';
/** Whether a person undid what took the place of this very version, or of the same boards before a language was added to them. */
const putBack = async (tx: Db, game: ReadGame, day: string, version: string): Promise<boolean> =>
  (await tx`
    SELECT 1 FROM harness.replaced_days u WHERE u.game = ${game} AND u.day = ${day} AND u.undone_at IS NOT NULL AND starts_with(u.plan, ${PLAN_MARK})
       AND (u.content_version = ${version}::bigint OR (u.game = 'codenames' AND EXISTS (
         SELECT 1 FROM public.codenames_word_days d WHERE d.day = u.day AND d.content_version = ${version}::bigint AND d.boards @> u.content))) LIMIT 1`).length > 0;

const event = (tx: Db, level: 'info' | 'warn', message: string) => tx`INSERT INTO harness.events (type, level, message) VALUES ('day_judge', ${level}, ${message.slice(0, 1000)})`;
const save = (tx: Db, game: ReadGame, day: string, version: string, state: State, parts: readonly Part[], note = '') => tx`
  INSERT INTO harness.day_reads (game, day, content_version, state, parts, note) VALUES (${game}, ${day}, ${version}, ${state}, ${tx.json(parts as never)}, ${note.slice(0, 500)})
  ON CONFLICT (game, day) DO UPDATE SET content_version = EXCLUDED.content_version, state = EXCLUDED.state, parts = EXCLUDED.parts, note = EXCLUDED.note, updated_at = now()`;
const triesOf = async (db: Db): Promise<number> => { const n = await policy(db, 'days.readers.tries'); return typeof n === 'number' ? n : MOST_TRIES; };

/** Left out for a day, and to be asked for again after it. */
const leftOut = (p: Part) => (p.silent ?? 0) >= MOST_SILENT && (p.calls ?? 0) < CALLS_A_BOARD;
/** Writes down where a day stands, by what is known of its parts. */
async function settle(tx: Db, game: ReadGame, day: string, version: string, parts: readonly Part[], tries: number): Promise<State> {
  const all = parts.map((p) => ({ p, stage: stageOf(p, tries) }));
  const at = (stage: ReturnType<typeof stageOf>) => all.filter((x) => x.stage === stage).map((x) => x.p);
  const put = async (state: State, note = '') => { await save(tx, game, day, version, state, parts, note); return state; };
  const spent = (p: Part) => (p.calls ?? 0) >= CALLS_A_BOARD;
  const waits = (p: Part) => (p.silent ?? 0) < MOST_SILENT && !spent(p);
  if (at('read').some(waits)) return put('reading');
  if (at('second').some(waits)) return put('second');
  const left = [...at('read'), ...at('second')];
  // Another board of the day that is bad can be made again without these: they get their turn when that is done, or a day later.
  if (left.length && at('make').length + at('check').length + at('ready').length === 0) {
    const which = left.map((p) => p.part).join(', ');
    if (!left.every(spent)) return put('unread', `${which} could not be read, after ${MOST_SILENT} tries`);
    await event(tx, 'warn', `${DRAWN_GAMES[game].label}: the day of ${day} could not be read (${which}). A person should look at it`);
    return put('person', `${which} could not be read, after ${CALLS_A_BOARD} calls`);
  }
  const bad = all.filter((x) => x.stage !== 'fine');
  if (bad.length === 0) return put('good');
  const goesOn = bad.some((x) => x.stage !== 'stuck');
  if (!goesOn && bad.every(({ p }) => !p.hard && onlyTempts(p.said!) && onlyTempts(p.second!))) return put('good');
  const why = (await putBack(tx, game, day, version)) ? PUT_BACK : (await heldDays(tx, game, [day])).get(day) ?? (goesOn ? null : 'nothing better could be made');
  if (!why) return put('again');
  await put('person', why);
  await event(tx, 'warn', `${DRAWN_GAMES[game].label}: the day of ${day} is not good (${bad.map(({ p }) => p.part).join(', ')}) and stays as it is, because ${why}. A person should look at it`);
  return 'person';
}

type Asked = JudgedItem & { print: string; said?: Said };
/** Pure: a part after a reading of these prints. What the reader left out has no word: it is asked again, and a new board left out too often is given up. */
export function heard(p: Part, lane: Pick<Lane, 'second'>, answers: ReadonlyMap<string, Said | undefined>, model: string | null, calls = 1): Part {
  const word = (print: string): Word | undefined => { const said = answers.get(print); return said && model ? { ...said, model } : undefined; };
  const { silent = 0, ...before } = p;
  const rest = answers.has(p.print) ? { ...before, calls: (p.calls ?? 0) + calls } : before;
  const left = { ...rest, silent: silent + 1 };
  if (lane.second) {
    if (p.hard || p.second || !p.said || !answers.has(p.print)) return p;
    const second = word(p.print);
    return second && independent(p.said.model, second.model) ? { ...rest, second } : left;
  }
  if (!p.hard && !p.said && answers.has(p.print)) { const said = word(p.print); return said ? { ...rest, said } : left; }
  if (p.made && !p.made.said && answers.has(p.made.print)) {
    const said = word(p.made.print);
    const spent = (p.made.calls ?? 0) + calls;
    if (said) return { ...rest, made: { ...p.made, said, calls: spent } };
    if (left.silent < MOST_SILENT && spent < CALLS_A_BOARD) return { ...left, made: { ...p.made, calls: spent } };
    const { made: _, ...without } = rest;
    return without;
  }
  return p;
}

/** Takes in what a reader answered. Returns whether he is still at it. */
async function hear(tx: Db, lane: Lane, tries: number): Promise<boolean> {
  const id = await openReadingId(tx, lane.key);
  if (!id) return false;
  const reading = async () => (await tx<Array<{ made: Array<{ day: string; row: never; items: Asked[] }>; model: string | null; old: boolean }>>`SELECT made, model, created_at < now() - interval '24 hours' AS old FROM harness.day_readings WHERE id = ${id}`)[0]!;
  const { made, old } = await reading();
  const [job] = await tx<Array<{ failed: boolean; calls: number }>>`
    SELECT bool_or(j.status = 'failed') AS failed, (SELECT count(*)::int FROM harness.runs r WHERE r.job_id = ANY(array_agg(j.id))) AS calls FROM harness.jobs j WHERE j.kind = 'day_judge' AND j.input->>'reading' = ${id}`;
  const word = await answerOn(tx, lane.key, id, made);
  if (word === 'waits') { if (!old) return true; await abandon(tx, lane.key); }
  // One that waited a day for an account says nothing against its boards; one that was tried and came to nothing does.
  if ((word === 'waits' || word === 'failed') && !job?.failed && !job?.calls) return false;
  const { made: read, model } = await reading();
  for (const { day, items } of read) {
    const [row] = await tx<Array<{ version: string; state: State; parts: Part[] }>>`SELECT content_version::text AS version, state, parts FROM harness.day_reads WHERE game = 'codenames' AND day = ${day} FOR UPDATE`;
    if (!row || !(['reading', 'second', 'again', 'unread'] as State[]).includes(row.state)) continue;
    const answers = new Map(items.map((i) => [i.print, i.said]));
    await settle(tx, 'codenames', day, row.version, row.parts.map((p) => heard(p, lane, answers, model, job?.calls ?? 1)), tries);
  }
  return false;
}

/** Gives a reader the nearest boards that wait for him. */
async function ask(tx: Db, lane: Lane, today: string, open: string, tries: number, stored: boolean): Promise<void> {
  const [lately] = await tx<Array<{ calls: number; rests: boolean; able: boolean }>>`
    SELECT (SELECT count(*) FROM harness.runs r JOIN harness.jobs j ON j.id = r.job_id
             WHERE r.agent_slug = ANY(${tx.array(LANES.map((l) => l.agent))}::text[]) AND r.started_at > now() - interval '24 hours' AND j.kind = 'day_judge' AND j.input->>'game' = 'codenames')::int
         + (SELECT coalesce(sum(j.max_attempts - j.attempts), 0) FROM harness.jobs j WHERE j.kind = 'day_judge' AND j.input->>'game' = 'codenames' AND j.status IN ('queued', 'running'))::int AS calls,
           EXISTS (SELECT 1 FROM harness.day_readings WHERE game = ${lane.key} AND status = 'failed' AND finished_at > now() - make_interval(hours => ${REST_HOURS})) AS rests,
           EXISTS (SELECT 1 FROM harness.worker_skills WHERE skill = ${SKILL} AND seen_at > now() - interval '2 hours') AS able`;
  const perDay = Number(await policy(tx, 'days.readers.per_day'));
  const calls = Math.min(CALLS_A_JOB, (Number.isFinite(perDay) ? perDay : 0) - lately!.calls);
  if (lately!.rests || !lately!.able || calls < 1) return;
  const rows = await tx<Array<{ day: string; number: number; version: string; content: Record<string, unknown>; parts: Part[] }>>`
    SELECT d.day::text AS day, d.number, d.content_version::text AS version, d.boards AS content, r.parts FROM codenames_word_days d
      JOIN harness.day_reads r ON r.game = 'codenames' AND r.day = d.day AND r.content_version = d.content_version
     WHERE d.day BETWEEN ${open}::date AND ${addDays(today, AHEAD)}::date AND r.state = ANY(${tx.array(lane.second ? ['second'] : ['reading', 'again'])}::text[]) AND (${stored} OR r.stored_as IS DISTINCT FROM d.content_version) ORDER BY d.day`;
  for (const r of rows) {
    const textOf = (lang: string, board: unknown) => boardText(lang as RoomLocale, board as Parameters<typeof boardText>[1]);
    const items = r.parts.flatMap((p): Asked[] => {
      const stage = stageOf(p, tries);
      if (stage === 'check') return lane.second ? [] : [{ key: p.part, print: p.made!.print, text: textOf(p.part, p.made!.board) }];
      return stage === (lane.second ? 'second' : 'read') && (p.silent ?? 0) < MOST_SILENT && (p.calls ?? 0) < CALLS_A_BOARD && printOf(p.part, r.content[p.part]) === p.print ? [{ key: p.part, print: p.print, text: textOf(p.part, r.content[p.part]) }] : [];
    }).slice(0, BOARDS_A_CALL);
    if (items.length === 0) continue;
    const of = (i: Asked) => r.parts.find((p) => p.part === i.key)!;
    const first = of(items[0]!).said?.model;
    const left = Math.min(...items.map((i) => CALLS_A_BOARD - ((of(i).made?.print === i.print ? of(i).made!.calls : of(i).calls) ?? 0)));
    // The day itself is not kept with the reading: it is stored already.
    await handToJudge(tx, lane.key, today, [{ day: r.day, number: r.number, contentVersion: Number(r.version), content: {} }], [items], { kept: new Map(), seen: '' },
      { agent: lane.agent, tries: Math.min(calls, left), input: { game: 'codenames', ...(lane.second && { not_by: first }) } });
    return;
  }
}

/** One look at a game: takes in what the readers said, marks what players get unread, checks the next days. Returns the days to make again. */
async function look(game: ReadGame, clock?: Date): Promise<string[]> {
  const { table, label } = DRAWN_GAMES[game];
  return await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SET LOCAL lock_timeout = '5s'`;
    // The makers of the game wait for this lock.
    await tx`SET LOCAL statement_timeout = '10s'`;
    await tx`SELECT pg_advisory_xact_lock(hashtext(${lockOf(game)}))`;
    if ((await policy(tx, `days.${game}.store`)) !== true || (await policy(tx, `days.${game}.judge`)) !== true) {
      if (game === 'codenames') for (const lane of LANES) if (await openReadingId(tx, lane.key)) await abandon(tx, lane.key);
      return [];
    }
    const stored = (await policy(tx, 'days.readers.stored')) === true;
    const tries = await triesOf(tx);
    const now = clock ?? new Date();
    const today = georgiaDay(now);
    const open = firstOpenDay(now);

    const busy = new Set<string>();
    if (game === 'codenames') for (const lane of LANES) if (await hear(tx, lane, tries)) busy.add(lane.key);

    const [pack] = game === 'draft' ? await tx<Array<{ release: string }>>`SELECT release FROM draft_packs WHERE active ORDER BY release DESC LIMIT 1` : [];
    const by = pack ? draftBy(pack.release) : RULES;
    // What code or silent readers left is looked at again every day: new records or words can mend it.
    const stands = (await tx.unsafe<DayRow[]>(`
      SELECT d.day::text AS day, d.content_version::text AS version, r.state, r.content_version::text AS read, (r.stored_as = d.content_version) IS TRUE AS before, r.parts,
             ((r.state = 'person' AND NOT jsonb_path_exists(r.parts, '$[*].hard')) OR r.updated_at > now() - interval '1 day') IS TRUE AS resting,
             (r.state = 'again' AND EXISTS (SELECT 1 FROM harness.replaced_days u WHERE u.game = $1 AND u.day = d.day AND u.content_version = d.content_version AND u.undone_at IS NOT NULL)) IS TRUE AS undone,
             ${!DAYS_BESIDE[game] ? 'false' : `(r.state = 'good' AND EXISTS (SELECT 1 FROM public.${table} n WHERE n.day < d.day AND n.day >= d.day - ${DAYS_BESIDE[game]} AND n.updated_at > r.updated_at))`} AS beside
        FROM public.${table} d LEFT JOIN harness.day_reads r ON r.game = $1 AND r.day = d.day WHERE d.day BETWEEN $2::date AND $3::date ORDER BY d.day`, [game, today, addDays(today, AHEAD)]))
      .filter((r) => !r.before || stored);
    // A day somebody has played is final: it is not read any more, and takes no other day's turn.
    const gone = await playedDays(tx, game, open);
    for (const r of stands) if (gone.has(r.day) && (r.read !== r.version || !(['good', 'late'] as Array<State | null>).includes(r.state)))
      await save(tx, game, r.day, r.version, 'late', r.read === r.version ? r.parts ?? [] : [], `${r.state === 'again' || r.state === 'person' ? 'It was found bad' : 'Its check did not end'}, but ${PLAYED}`);
    const rows = stands.filter((r) => !gone.has(r.day));

    const late = rows.filter((r) => r.day < open && !(['good', 'person', 'late'] as Array<State | null>).includes(r.state));
    for (const r of late) await save(tx, game, r.day, r.version, 'late', r.parts ?? [], r.state === 'again' ? 'It was found bad and not changed in time' : 'Players get it unchecked: its turn did not come in time');
    if (late.length) await event(tx, 'warn', `${label}: ${late.map((r) => r.day).join(', ')} ${late.length === 1 ? 'goes' : 'go'} to players without a finished check`);

    const again = rows.filter((r) => r.day >= open && r.state === 'again' && !r.undone && r.read === r.version).map((r) => r.day);
    const todo = rows.filter((r) => r.day >= open && (r.read !== r.version || r.undone || r.beside || r.state === 'old' || (r.state === 'good' && r.parts?.some((p) => p.by !== by)) || ((r.state === 'person' || r.state === 'unread' || (r.state === 'again' && r.parts?.some(leftOut))) && !r.resting))).slice(0, DAYS_A_ROUND[game]);
    if (todo.length) {
      const checker = await checkerOf(game, tx, todo.map((r) => r.day));
      for (const s of await contentOf(tx, game, todo.map((r) => r.day))) {
        // A word stays with the very board it was said of, and so does what was tried for it.
        const known = new Map((todo.find((r) => r.day === s.day)!.parts ?? []).flatMap((p) => (p.hard ? [] : [[p.print, p] as const])));
        const parts = checker.parts(s.day, s.content).map(({ part, faults, whole }): Part => {
          const print = printOf(part, whole);
          if (faults.length || game !== 'codenames') return { part, print, by: checker.by, said: byCode(faults), ...(faults.length && { hard: true as const }) };
          const { silent: _, ...before } = known.get(print) ?? {};
          return { ...before, part, print, by: checker.by };
        });
        if ((await settle(tx, game, s.day, s.version, parts, tries)) === 'again') again.push(s.day);
      }
    }
    if (game === 'codenames') for (const lane of LANES) if (!busy.has(lane.key)) await ask(tx, lane, today, open, tries, stored);
    return again;
  }) as string[];
}

const OFF = 'changing days is switched off';
/** Asked in the transaction that changes a day, whatever was true when the new one was made. */
export const mayReplace = (game: ReadGame, s: Stored, parts: readonly Part[], next: { content: object; version: number }, tries: number) => async (tx: Db): Promise<string | null> => {
  for (const key of [`days.${game}.store`, `days.${game}.judge`, 'days.readers.replace']) if ((await policy(tx, key)) !== true) return OFF;
  const [row] = await tx`SELECT 1 FROM harness.day_reads WHERE game = ${game} AND day = ${s.day} AND content_version = ${s.version}::bigint AND state = 'again' AND parts = ${tx.json(parts as never)} FOR UPDATE`;
  if (!row) return 'read anew since';
  if ((await tx`SELECT 1 FROM harness.day_reads WHERE game = ${game} AND day = ${s.day} AND stored_as = ${s.version}::bigint`).length && (await policy(tx, 'days.readers.stored')) !== true) return OFF;
  // Held until the day is written; a pack that is changing right now counts as another one.
  if (game === 'draft') return (await tx`SELECT 1 FROM draft_packs WHERE active AND release = ${(next.content as DraftDaySetup).release} FOR SHARE SKIP LOCKED`).length ? null : 'another player pack is in use since';
  if (game !== 'codenames') return null;
  const [was, will] = [s.content, next.content] as Array<Record<string, unknown>>;
  const unproven = Object.keys({ ...was, ...will }).filter((lang) => printOf(lang, was![lang]) !== printOf(lang, will![lang])).filter((lang) => {
    const p = parts.find((x) => x.part === lang);
    return !p || stageOf(p, tries) !== 'ready' || p.print !== printOf(lang, was![lang]) || p.made!.print !== printOf(lang, will![lang]);
  });
  return unproven.length ? `not read by both: ${unproven.join(', ')}` : null;
};

/** Deals the boards a day still needs; they wait beside the old ones until they were read. */
async function dealAgain(s: Stored, parts: readonly Part[], tries: number, checker: Checker): Promise<void> {
  let content = { ...s.content, ...Object.fromEntries(parts.flatMap((p) => (p.made ? [[p.part, p.made.board]] : []))) } as Record<string, object>;
  const next: Part[] = [];
  for (const p of parts) {
    if (stageOf(p, tries) !== 'make') { next.push(p); continue; }
    // A new board that is bad is mended further; one that is only not good gives way to another in the place of the old one.
    const further = p.made?.said && isBad(p.made.said) ? p.made.said : null;
    if (!further) content = { ...content, [p.part]: (s.content as Record<string, object>)[p.part]! };
    const words = further ? further.words : p.hard ? [] : [...(p.said?.words ?? []), ...(p.second?.words ?? [])];
    const made = await checker.again(s.day, content, new Map([[p.part, [...new Set(words ?? [])]]]));
    const { made: _, silent: __, ...rest } = p;
    if (made) content = made.content as Record<string, object>;
    next.push(made ? { ...rest, tries: (p.tries ?? 0) + 1, made: { board: content[p.part]!, print: printOf(p.part, content[p.part]) } } : { ...rest, stuck: true });
  }
  await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SET LOCAL lock_timeout = '5s'`;
    // Another server may have been at it meanwhile.
    const [row] = await tx`SELECT 1 FROM harness.day_reads WHERE game = 'codenames' AND day = ${s.day} AND content_version = ${s.version}::bigint AND state = 'again' AND parts = ${tx.json(parts as never)} FOR UPDATE`;
    if (row) await settle(tx, 'codenames', s.day, s.version, next, tries);
  });
}

/** Makes the nearest bad day again: one of a game in a round, so none is made to stand beside another that then did not go in. */
async function mend(game: ReadGame, days: readonly string[], clock?: Date): Promise<string[]> {
  if (days.length === 0 || (await policy(sql, 'days.readers.replace')) !== true) return [];
  const tries = await triesOf(sql);
  const rows = await sql<Array<{ day: string; version: string; parts: Part[] }>>`SELECT day::text AS day, content_version::text AS version, parts FROM harness.day_reads WHERE game = ${game} AND state = 'again' AND day = ANY(${sql.array([...days])}::date[]) ORDER BY day`;
  // A day whose new boards are being read takes no other day's turn.
  const todo = rows.filter((r) => !r.parts.some((p) => stageOf(p, tries) === 'check')).slice(0, 1);
  if (todo.length === 0) return [];
  const span = todo.map((r) => r.day);
  // Read before anything the new day is made from. The boards of Codenames follow no rule from day to day.
  const versions = game === 'codenames' ? null : await versionsOf(sql, game);
  const checker = await checkerOf(game, sql, span);
  const done: string[] = [];
  for (const s of await contentOf(sql, game, span)) {
    const row = todo.find((r) => r.day === s.day && r.version === s.version);
    if (!row) continue;
    const still = sql`game = ${game} AND day = ${s.day} AND content_version = ${s.version}::bigint AND state = 'again'`;
    // The next round looks at it anew, so it takes no other day's turn.
    const anew = () => sql`UPDATE harness.day_reads SET content_version = 0 WHERE ${still}`;
    let made: { content: object; version: number } | null;
    if (game === 'codenames') {
      if (row.parts.some((p) => stageOf(p, tries) === 'make')) { await dealAgain(s, row.parts, tries, checker); continue; }
      const content = { ...s.content, ...Object.fromEntries(row.parts.filter((p) => stageOf(p, tries) === 'ready').map((p) => [p.part, p.made!.board])) } as WordBoards;
      if (checker.parts(s.day, content).some((p) => p.faults.length && stageOf(row.parts.find((x) => x.part === p.part)!, tries) !== 'stuck')) { await anew(); continue; }
      made = { content, version: boardsVersion(content) };
    } else {
      // Found bad some rounds ago, perhaps: records and days beside it may have changed.
      if (checker.parts(s.day, s.content).every((p) => p.faults.length === 0)) { await anew(); continue; }
      made = await checker.again(s.day, s.content, new Map());
    }
    if (await putBack(sql, game, s.day, s.version)) { await anew(); continue; }
    if (!made) {
      if ((await sql`UPDATE harness.day_reads SET state = 'person', note = 'nothing better could be made', updated_at = now() WHERE ${still} RETURNING day`).length)
        await event(sql, 'warn', `${DRAWN_GAMES[game].label}: nothing better could be made for ${s.day}, so it stays as it is. A person should look at it`);
      continue;
    }
    const next = made;
    const [out] = await loadDays(newPlan(game, clock ?? new Date(), [{ ...plannedDay(s, next, { before: '', after: '' }), ...(versions && { beside: besidesOf(versions, s.day) }) }]), 1, clock, {
      guard: mayReplace(game, s, row.parts, next, tries),
      // What was read of the new boards is what is known of the day from now on.
      ...(game === 'codenames' && { done: async (tx: Db) => { await settle(tx, game, s.day, String(next.version), row.parts.map((p) => (stageOf(p, tries) === 'ready' ? { part: p.part, print: p.made!.print, ...(p.by && { by: p.by }), said: p.made!.said!, calls: p.made!.calls ?? 0 } : p)), tries); } }),
    });
    if (out?.done) { done.push(s.day); continue; }
    logger.warn({ game, day: s.day, why: out?.why }, 'A bad day was not replaced');
    if (out?.why !== OFF) await anew();
  }
  return done;
}

export const dayReaders = {
  /** One round of one game. Returns the days it made again. `clock`: for tests; without it every transaction asks the time itself. */
  async round(game: ReadGame, clock?: Date): Promise<string[]> {
    // The player pack is large: it is read before the lock that the makers wait for.
    if (game === 'draft' && (await policy(sql, 'days.draft.judge')) === true && (await sql`SELECT 1 FROM draft_packs WHERE active`).length) await draftKnown(sql);
    return mend(game, await look(game, clock), clock);
  },

  async runDue(): Promise<void> {
    for (const game of READ_GAMES) await dayReaders.round(game).catch((err: unknown) => logger.warn({ err, game }, 'Stored days of a game not checked'));
  },
};

const says = (who: string, s: Said) => `${who}: ${s.verdict}.${s.why ? ` ${s.why}` : ''}`;
/** What was said of the parts of one stored day, by the place of each in the day, in words for people. */
export async function readerNotes(game: string, day: string): Promise<Map<number, string>> {
  if (!READ_GAMES.includes(game as ReadGame)) return new Map();
  const { table } = DRAWN_GAMES[game as ReadGame];
  const [row] = await sql.unsafe<Array<{ state: State | null; parts: Part[] | null; note: string | null; replace: boolean }>>(
    `SELECT r.state, r.parts, r.note, coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'days.readers.replace'), false) AS replace
       FROM public.${table} d LEFT JOIN harness.day_reads r ON r.game = $1 AND r.day = d.day AND r.content_version = d.content_version WHERE d.day = $2::date`, [game, day]);
  if (!row) return new Map();
  const out = new Map((row.parts ?? []).flatMap((p, i) => (p.said ? [[i, p.hard || game !== 'codenames' ? `${p.said.why}.` : [says('Day Judge', p.said), p.second && says('Second reader', p.second)].filter(Boolean).join(' ')] as const] : [])));
  const standing: Record<State, string> = {
    old: 'Not checked: it was stored before the checks began.', reading: 'Not read to the end yet.', second: 'Waits for the second reader, and stays as it is.', good: '',
    again: row.replace ? 'Found bad: a new one is being made and read.' : 'Found bad, and stays as it is: changing days is switched off.', unread: `Not read: ${row.note}. It is tried again a day later.`,
    person: `Waits for a person: ${row.note}.`, late: `${row.note}.`,
  };
  const first = row.state ? standing[row.state] : 'Not checked yet.';
  if (first) out.set(0, [first, out.get(0)].filter(Boolean).join(' '));
  return out;
}

/** The coming days of a game that are stored: how many, and which are not covered by a finished check. `next`: the nearest of these. */
export interface Coverage { days: number; unread: number; second: number; bad: number; person: string[]; next: string | null }
/** By game, for the days players do not have yet. A day the team marked Bad is open until the mark goes; one it marked Good needs no other person. */
export async function coverage(clock: Date = new Date()): Promise<Map<string, Coverage>> {
  const today = releaseDay(clock);
  const out = new Map<string, Coverage>();
  for (const game of READ_GAMES) {
    const [pack] = game === 'draft' ? await sql<Array<{ release: string }>>`SELECT release FROM draft_packs WHERE active ORDER BY release DESC LIMIT 1` : [];
    const by = pack ? draftBy(pack.release) : RULES;
    const rows = await sql.unsafe<Array<{ day: string; state: State | null; by: string | null; mark: 'good' | 'bad' | null }>>(`
      SELECT d.day::text AS day, r.state, r.parts->0->>'by' AS by, (SELECT min(m.mark) FROM harness.content_marks m WHERE m.game = $1 AND m.shelf = 'days' AND left(m.item_id, 10) = d.day::text) AS mark
        FROM public.${DRAWN_GAMES[game].table} d LEFT JOIN harness.day_reads r ON r.game = $1 AND r.day = d.day AND r.content_version = d.content_version
       WHERE d.day > $2::date ORDER BY d.day`, [game, today]);
    const open = rows.map((r) => ({ ...r, state: r.mark === 'bad' ? 'person' as const : r.state === 'good' && r.by !== by ? null : r.state }))
      .filter((r) => r.state !== 'good' && !(r.state === 'person' && r.mark === 'good'));
    const of = (...states: State[]) => open.filter((r) => r.state && states.includes(r.state));
    const [second, bad, person] = [of('second'), of('again'), of('person')];
    out.set(game, { days: rows.length, unread: open.length - second.length - bad.length - person.length, second: second.length, bad: bad.length, person: person.map((r) => r.day), next: open[0]?.day ?? null });
  }
  return out;
}
