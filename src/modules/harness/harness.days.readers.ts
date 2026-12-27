import { createHash, randomBytes, randomInt } from 'node:crypto';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { releaseDay } from '../buscaminas/buscaminas.days.js';
import { boardsVersion, loadDecks, wordBoardsSchema, type WordBoards } from '../codenames/codenames.word-days.js';
import { dealDaily, swapWords } from '../codenames/codenames.words.js';
import { draftDaySetupSchema, draftPacks, type DraftDaySetup } from '../draft/draft.content.js';
import type { DraftPack } from '../draft/draft.universe.js';
import { dayRaceSchema, type DayRace } from '../football-race/football-race.types.js';
import { fold } from '../room/games/codenames/codenames.rules.js';
import type { RoomLocale } from '../room/room.types.js';
import { raceTournamentDataSchema } from '../room/games/football-race/football-race.rules.js';
import { BOARD_LANGUAGES, boardFaults, boardText, draftFaults, knownPeople, raceFaults } from './harness.days.checks.js';
import { DRAWN_GAMES, lockOf, policy } from './harness.days.drawn.js';
import { daysApart } from './harness.days.facts.js';
import { abandon, answerOn, handToJudge, openReadingId, type Said } from './harness.days.judge.js';
import { BIG_NATIONS, foursomeKey, nextTo, RACE_REST, raceDay, raceFacts, tiredNations } from './harness.days.race.js';
import { firstOpenDay, heldDays, loadDays, type Plan, type PlannedDay } from './harness.days.remake.js';

// Football Race, Codenames and Football Draft store their days weeks ahead, so the calendar never runs empty. Here each stored
// day is checked before its players get it, and a bad one is made again (its old self stays in harness.replaced_days).
//
//   code       decides Football Race and Football Draft, and the form of a Codenames board (harness.days.checks.ts). A day
//              with a fault never passes: it is made again until it has none, or a person is asked.
//   Day Judge  reads what is left of Codenames, one language's board at a time: whether the clues lead to their words and to
//              no other. The words that spoil a board leave it, at most twice for one day, then a person is asked,
//              unless all that is left is a word of the other side that tempts: that is a note.
//
// What is known of each day is in harness.day_reads. `old` there: stored before this began, and checked only with
// days.readers.stored, or once it was made again.

type Db = typeof sql;
export type ReadGame = 'football-race' | 'codenames' | 'draft';
export const READ_GAMES: readonly ReadGame[] = ['football-race', 'codenames', 'draft'];
const COLUMN: Record<ReadGame, string> = { 'football-race': 'race', codenames: 'boards', draft: 'setup' };

/** `print`: of what was read, so a board that did not change is not read again. `hard`: a fault code found. `silent`: how often the judge read the others and left this one out. */
interface Part { part: string; print: string; said?: Said; hard?: true; silent?: number }
type State = 'old' | 'reading' | 'good' | 'again' | 'person' | 'late';
interface DayRow { day: string; version: string; state: State | null; read: string | null; parts: Part[] | null; resting: boolean; undone: boolean; beside: boolean }

/** Days ahead of today that are looked at: the furthest any of the three may be asked to store. */
const AHEAD = 90;
/** Boards the judge gets in one call, and days looked into in one round. */
const BOARDS_A_CALL = 4;
const DAYS_A_ROUND: Record<ReadGame, number> = { 'football-race': 10, codenames: 3, draft: 20 };
/** Days made again in one round: dealing takes real work. */
const REMADE_A_ROUND = 3;
/** The judge may turn a day down this often, when days.readers.tries does not say otherwise. */
const MOST_TRIES = 2;
/** All that is wrong with a board is a word of the other side that tempts: after the last try it is played, with his note beside it in HQ. */
const onlyTempts = (s: Said) => !s.doubt && s.reasons.length > 0 && s.reasons.every((r) => r === 'trap word');
const REST_HOURS = 3;
/** A race looks back six days, and a draft day to the last one of its league: when one of these changed, a good day is checked again. */
const DAYS_BESIDE = 14;
export const PLAN_MARK = 'reader:';

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const printOf = (text: string) => createHash('md5').update(text).digest('hex');
const isBad = (s: Said) => s.verdict === 'weak' || !!s.doubt;
const byCode = (faults: readonly string[]): Said => ({ id: '', verdict: faults.length ? 'weak' : 'good', reasons: [], right: null, doubt: '', why: faults.length ? `Found by code: ${faults.join('; ')}` : 'Checked by code' });

/** The parts that are bad, each with the words that spoil it, where the judge named them. */
type Bad = ReadonlyMap<string, readonly string[]>;

/** What code says of the days of one game, and how a bad one is made again. It remembers what it made, so days in a row fit together. */
interface Checker {
  /** `text`: what the judge still has to read. */
  parts(day: string, content: unknown): Array<{ part: string; faults: string[]; text: string }>;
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
    parts(day, content) {
      const race = read(content);
      return [{ part: 'race', faults: race ? faultsOf(day, race) : ['It cannot be read'], text: race ? `${race.data.tournament.label.en}: ${race.racers.join(', ')}` : '' }];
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
async function draftChecker(db: Db): Promise<Checker> {
  const { release, known, u } = await draftKnown(db);
  const days = new Map((await db<Array<{ day: string; setup: unknown }>>`SELECT day::text AS day, setup FROM draft_days ORDER BY day`).flatMap((r) => { const s = draftDaySetupSchema.safeParse(r.setup); return s.success ? [[r.day, s.data] as const] : []; }));
  const around = (day: string) => {
    const mine = days.get(day);
    const lastSame = [...days].filter(([d, s]) => d < day && s.leagueId === mine?.leagueId).at(-1)?.[1];
    return { release, known, before: days.get(addDays(day, -1)), lastSame };
  };
  return {
    parts(day, content) {
      const setup = draftDaySetupSchema.safeParse(content);
      return [{ part: 'draft', faults: setup.success ? draftFaults(u, setup.data, around(day)) : ['It cannot be read'], text: setup.success ? `${setup.data.leagueId}, ${setup.data.era}, ${setup.data.formation}, ${setup.data.seed}` : '' }];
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
    parts(_day, content) {
      const all = wordBoardsSchema.safeParse(content).data;
      if (!all) return [{ part: 'en', faults: ['It cannot be read'], text: '' }];
      // HQ shows the languages a day has in this order; one that is missing comes after them.
      const langs = [...BOARD_LANGUAGES].sort((a, b) => Number(!all[a]) - Number(!all[b]));
      return langs.map((lang) => ({ part: lang, faults: boardFaults(lang, all), text: all[lang] ? boardText(lang, all[lang]) : '' }));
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
const checkerOf = (game: ReadGame, db: Db, days: readonly string[]): Promise<Checker> => (game === 'football-race' ? raceChecker(db, days) : game === 'draft' ? draftChecker(db) : boardChecker(db, days));

interface Stored { day: string; number: number; version: string; content: object }
// Table and column come from the fixed lists above.
const contentOf = (db: Db, game: ReadGame, days: readonly string[]): Promise<Stored[]> =>
  db.unsafe<Stored[]>(`SELECT day::text AS day, number, content_version::text AS version, ${COLUMN[game]} AS content FROM public.${DRAWN_GAMES[game].table} WHERE day = ANY($1::date[]) ORDER BY day`, [[...days]]);

const plannedDay = (s: Stored, made: { content: object; version: number }, texts: { before: string; after: string }): PlannedDay => ({
  day: s.day, before: { number: s.number, version: s.version, content: s.content, apart: null }, after: { day: s.day, number: s.number, contentVersion: made.version, content: made.content },
  items: { before: [{ key: s.day, text: texts.before }], after: [{ key: s.day, text: texts.after }] }, state: 'good',
});
const newPlan = (game: ReadGame, now: Date, days: PlannedDay[]): Plan => ({ id: `${PLAN_MARK}${game}-${now.toISOString().slice(0, 19)}-${randomBytes(3).toString('hex')}`, game, madeAt: now.toISOString(), rooms: '', days, left: [] });

/** What the Day Judge did not like: day → language → why, and the words that spoil the board. */
export type Judged = Record<string, Record<string, { why: string; words: string[] }>>;
export interface BadDay { day: string; faults: Array<{ part: string; why: string }> }
/**
 * Reads only: the stored days that are bad, nearest first, and each made again (scripts/remake-days.ts --bad; loadDays and
 * undoPlan do the rest). `judged`: boards read elsewhere, outside HQ.
 */
export async function planBadDays(game: ReadGame, { from, to, judged = {}, now = new Date() }: { from: string; to: string; judged?: Judged; now?: Date }): Promise<{ plan: Plan; bad: BadDay[]; read: number; skipped: Map<string, string> }> {
  if (from < firstOpenDay(now)) throw new Error(`Only days from ${firstOpenDay(now)} on: today and tomorrow stay as they are`);
  const span = Array.from({ length: Math.max(0, daysApart(from, to) + 1) }, (_, i) => addDays(from, i));
  const stored = span.length ? await contentOf(sql, game, span) : [];
  const skipped = await heldDays(sql, game, stored.map((s) => s.day));
  for (const s of stored) if (await putBack(sql, game, s.day, s.version)) skipped.set(s.day, PUT_BACK);
  const plan = newPlan(game, now, []);
  const bad: BadDay[] = [];
  if (stored.length === 0) return { plan, bad, read: 0, skipped };
  const checker = await checkerOf(game, sql, span);
  for (const s of stored) {
    const parts = checker.parts(s.day, s.content);
    // A word he named that is no longer there: he read another board.
    const said = (part: string) => { const j = judged[s.day]?.[part]; const cards = game === 'codenames' ? wordBoardsSchema.safeParse(s.content).data?.[part as RoomLocale]?.cards ?? [] : []; return j && j.words.length > 0 && j.words.every((w) => cards.some((c) => fold(c.word) === fold(w))) ? j : undefined; };
    const faults = parts.flatMap((p) => { const j = said(p.part); const why = [...p.faults, ...(j ? [j.why] : [])]; return why.length ? [{ part: p.part, why: why.join('; ') }] : []; });
    if (faults.length === 0) continue;
    bad.push({ day: s.day, faults });
    if (skipped.has(s.day)) continue;
    const names = faults.map((f) => f.part);
    const made = await checker.again(s.day, s.content, new Map(faults.map((f) => [f.part, said(f.part)?.words ?? []])));
    if (!made) { plan.left.push(s.day); continue; }
    const text = (all: typeof parts) => all.filter((p) => names.includes(p.part)).map((p) => p.text).join(' || ');
    plan.days.push(plannedDay(s, made, { before: text(parts), after: text(checker.parts(s.day, made.content)) }));
  }
  return { plan, bad, read: stored.length, skipped };
}

const PUT_BACK = 'a person put it back';
/** Whether a person undid what took the place of this very version. */
const putBack = async (tx: Db, game: ReadGame, day: string, version: string): Promise<boolean> =>
  (await tx`SELECT 1 FROM harness.replaced_days WHERE game = ${game} AND day = ${day} AND content_version = ${version}::bigint AND undone_at IS NOT NULL AND starts_with(plan, ${PLAN_MARK}) LIMIT 1`).length > 0;

/** A board he leaves out again and again must not keep the others waiting: it counts as one he does not like. */
const MOST_SILENT = 3;
const heard = (p: Part, said: Said | undefined): Part => {
  if (said) return { ...p, said };
  const silent = (p.silent ?? 0) + 1;
  return { ...p, silent, ...(silent >= MOST_SILENT && { said: { id: '', verdict: 'ok', reasons: [], right: null, doubt: 'no answer', why: `The Day Judge gave no answer ${silent} times` } }) };
};
const event = (tx: Db, level: 'info' | 'warn', message: string) => tx`INSERT INTO harness.events (type, level, message) VALUES ('day_judge', ${level}, ${message.slice(0, 1000)})`;
const save = (tx: Db, game: ReadGame, day: string, version: string, state: State, parts: readonly Part[], note = '') => tx`
  INSERT INTO harness.day_reads (game, day, content_version, state, parts, note) VALUES (${game}, ${day}, ${version}, ${state}, ${tx.json(parts as never)}, ${note.slice(0, 500)})
  ON CONFLICT (game, day) DO UPDATE SET content_version = EXCLUDED.content_version, state = EXCLUDED.state, parts = EXCLUDED.parts, note = EXCLUDED.note, updated_at = now()`;

async function triesOf(db: Db, game: ReadGame, day: string): Promise<{ had: number; left: number }> {
  const [row] = await db<[{ had: number }]>`SELECT count(*)::int AS had FROM harness.replaced_days WHERE game = ${game} AND day = ${day} AND undone_at IS NULL AND starts_with(plan, ${PLAN_MARK})`;
  return { had: row.had, left: Number(await policy(db, 'days.readers.tries') ?? MOST_TRIES) - row.had };
}

/** Where a day stands once all of it was read. */
async function settle(tx: Db, game: ReadGame, s: Stored, parts: readonly Part[]): Promise<State> {
  const label = DRAWN_GAMES[game].label;
  const bad = parts.filter((p) => isBad(p.said!));
  if (bad.length === 0) { await save(tx, game, s.day, s.version, 'good', parts); return 'good'; }
  const tries = await triesOf(tx, game, s.day);
  const spent = !bad.some((p) => p.hard) && tries.left <= 0;
  if (spent && bad.every((p) => onlyTempts(p.said!))) { await save(tx, game, s.day, s.version, 'good', parts); return 'good'; }
  const held = (await heldDays(tx, game, [s.day])).get(s.day);
  const why = (await putBack(tx, game, s.day, s.version)) ? PUT_BACK : held ?? (spent ? `it was made again ${tries.had} times already` : null);
  if (!why) { await save(tx, game, s.day, s.version, 'again', parts); return 'again'; }
  await save(tx, game, s.day, s.version, 'person', parts, why);
  await event(tx, 'warn', `${label}: the day of ${s.day} is not good (${bad.map((p) => p.part).join(', ')}) and stays as it is, because ${why}. A person should look at it`);
  return 'person';
}

/** One look at a game: takes in the judge's word, marks what players get unread, checks the next days. Returns the days to make again. */
async function look(game: ReadGame, now: Date): Promise<string[]> {
  const { table, label } = DRAWN_GAMES[game];
  return await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SET LOCAL lock_timeout = '5s'`;
    await tx`SET LOCAL statement_timeout = '30s'`;
    await tx`SELECT pg_advisory_xact_lock(hashtext(${lockOf(game)}))`;
    if ((await policy(tx, `days.${game}.store`)) !== true || (await policy(tx, `days.${game}.judge`)) !== true) return [];
    const stored = (await policy(tx, 'days.readers.stored')) === true;
    const today = releaseDay(now);
    const open = firstOpenDay(now);

    const reading = game === 'codenames' ? await openReadingId(tx, game) : null;
    let waits = false;
    if (reading) {
      const madeOf = async () => (await tx<Array<{ made: Array<{ day: string; row: never; items: Array<{ key: string; text: string; said?: Said }> }> }>>`SELECT made FROM harness.day_readings WHERE id = ${reading}`)[0]!.made;
      const word = await answerOn(tx, game, reading, await madeOf());
      waits = word === 'waits';
      const [old] = waits ? await tx`SELECT 1 FROM harness.day_readings WHERE id = ${reading} AND created_at < now() - interval '24 hours'` : [];
      if (old) { await abandon(tx, game); waits = false; }
      if (word !== 'waits' && word !== 'failed') for (const { day, items } of await madeOf()) {
        const [row] = await tx<Array<{ parts: Part[] }>>`SELECT parts FROM harness.day_reads WHERE game = ${game} AND day = ${day} FOR UPDATE`;
        const said = new Map(items.map((i) => [printOf(i.text), i.said]));
        if (row) await tx`UPDATE harness.day_reads SET parts = ${tx.json(row.parts.map((p) => (said.has(p.print) && !p.said ? heard(p, said.get(p.print)) : p)) as never)}, updated_at = now() WHERE game = ${game} AND day = ${day}`;
      }
    }

    // A fault code found is looked at again every day: new records or words can mend it.
    const rows = (await tx.unsafe<DayRow[]>(`
      SELECT d.day::text AS day, d.content_version::text AS version, r.state, r.content_version::text AS read, r.parts,
             (r.state = 'person' AND NOT (jsonb_path_exists(r.parts, '$[*].hard') AND r.updated_at < now() - interval '1 day')) IS TRUE AS resting,
             (r.state = 'again' AND EXISTS (SELECT 1 FROM harness.replaced_days u WHERE u.game = $1 AND u.day = d.day AND u.content_version = d.content_version AND u.undone_at IS NOT NULL)) IS TRUE AS undone,
             ${game === 'codenames' ? 'false' : `(r.state = 'good' AND EXISTS (SELECT 1 FROM public.${table} n WHERE n.day < d.day AND n.day >= d.day - ${DAYS_BESIDE} AND n.updated_at > r.updated_at))`} AS beside
        FROM public.${table} d LEFT JOIN harness.day_reads r ON r.game = $1 AND r.day = d.day WHERE d.day BETWEEN $2::date AND $3::date ORDER BY d.day`, [game, today, addDays(today, AHEAD)]))
      .filter((r) => r.state !== 'old' || r.read !== r.version || stored);

    const late = rows.filter((r) => r.day < open && !(['good', 'person', 'late'] as Array<State | null>).includes(r.state));
    for (const r of late) await save(tx, game, r.day, r.version, 'late', r.parts ?? [], r.state === 'again' ? 'It was found bad too late to be changed' : 'Players get it unchecked: its turn did not come in time');
    if (late.length) await event(tx, 'warn', `${label}: ${late.map((r) => r.day).join(', ')} ${late.length === 1 ? 'goes' : 'go'} to players without a finished check`);

    const again = rows.filter((r) => r.day >= open && r.state === 'again' && !r.undone && r.read === r.version).map((r) => r.day);
    const todo = rows.filter((r) => r.day >= open && (r.read !== r.version || r.undone || r.beside || r.state === 'old' || r.state === 'reading' || (r.state === 'person' && !r.resting))).slice(0, DAYS_A_ROUND[game]);
    if (todo.length === 0) return again;
    const checker = await checkerOf(game, tx, todo.map((r) => r.day));
    const toRead: Array<{ s: Stored; parts: Array<Part & { text: string }> }> = [];
    for (const s of await contentOf(tx, game, todo.map((r) => r.day))) {
      const before = todo.find((r) => r.day === s.day)!.parts ?? [];
      const known = new Map(before.flatMap((p) => (p.said && !p.hard ? [[p.print, p.said] as const] : [])));
      const parts = checker.parts(s.day, s.content).map(({ part, faults, text }): Part & { text: string } => {
        const print = printOf(text);
        const said = faults.length || game !== 'codenames' ? byCode(faults) : known.get(print);
        const silent = before.find((p) => p.print === print)?.silent;
        return { part, print, text, ...(silent && { silent }), ...(said && { said }), ...(faults.length && { hard: true as const }) };
      });
      const kept = parts.map(({ text: _, ...p }) => p);
      if (kept.every((p) => p.said)) { if ((await settle(tx, game, s, kept)) === 'again') again.push(s.day); continue; }
      await save(tx, game, s.day, s.version, 'reading', kept);
      toRead.push({ s, parts: parts.filter((p) => !p.said) });
    }
    if (toRead.length === 0 || waits) return again;

    const perDay = Number(await policy(tx, 'days.readers.per_day'));
    const [lately] = await tx<Array<{ n: number; rests: boolean }>>`
      SELECT count(*)::int AS n, coalesce(bool_or(status = 'failed' AND finished_at > now() - make_interval(hours => ${REST_HOURS})), false) AS rests
        FROM harness.day_readings WHERE game = ${game} AND created_at > now() - interval '24 hours'`;
    if (lately!.rests || lately!.n >= (Number.isFinite(perDay) ? perDay : 0)) return again;
    const { s, parts } = toRead[0]!;
    // The day itself is not kept with the reading: it is stored already.
    await handToJudge(tx, game, today, [{ day: s.day, number: s.number, contentVersion: Number(s.version), content: {} }], [parts.slice(0, BOARDS_A_CALL).map((p) => ({ key: p.part, text: p.text }))], { kept: new Map(), seen: '' });
    return again;
  }) as string[];
}

/** Makes bad days again and puts them in place, one transaction a day; the next round checks them like any other. */
async function mend(game: ReadGame, days: readonly string[], now: Date): Promise<string[]> {
  const span = [...new Set(days)].sort().slice(0, REMADE_A_ROUND);
  if (span.length === 0) return [];
  const checker = await checkerOf(game, sql, span);
  const done: string[] = [];
  for (const s of await contentOf(sql, game, span)) {
    const [row] = await sql<Array<{ parts: Part[] }>>`SELECT parts FROM harness.day_reads WHERE game = ${game} AND day = ${s.day} AND content_version = ${s.version}::bigint AND state = 'again'`;
    if (!row) continue;
    const still = sql`game = ${game} AND day = ${s.day} AND content_version = ${s.version}::bigint AND state = 'again'`;
    // Once the tries are used up, only what code found is changed.
    const { left } = await triesOf(sql, game, s.day);
    const made = await checker.again(s.day, s.content, new Map(row.parts.filter((p) => p.said && isBad(p.said) && (p.hard || left > 0)).map((p) => [p.part, p.said!.words ?? []])));
    if (await putBack(sql, game, s.day, s.version)) continue;
    const out = made && (await loadDays(newPlan(game, now, [plannedDay(s, made, { before: '', after: '' })]), 1, now))[0];
    if (out?.done) {
      done.push(s.day);
      continue;
    }
    if (made) {
      logger.warn({ game, day: s.day, why: out?.why }, 'A bad day was not replaced');
      // The next round looks at it anew, so a day somebody marked meanwhile takes no other day's turn.
      await sql`UPDATE harness.day_reads SET state = 'reading' WHERE ${still}`;
      continue;
    }
    // Another server may have mended it meanwhile.
    if ((await sql`UPDATE harness.day_reads SET state = 'person', note = 'nothing better could be made', updated_at = now() WHERE ${still} RETURNING day`).length === 0) continue;
    await event(sql, 'warn', `${DRAWN_GAMES[game].label}: nothing better could be made for ${s.day}, so it stays as it is. A person should look at it`);
  }
  return done;
}

export const dayReaders = {
  /** One round of one game. Returns the days it made again. */
  async round(game: ReadGame, now: Date = new Date()): Promise<string[]> {
    // The player pack is large: it is read before the lock that the makers wait for.
    if (game === 'draft' && (await policy(sql, 'days.draft.judge')) === true && (await sql`SELECT 1 FROM draft_packs WHERE active`).length) await draftKnown(sql);
    return mend(game, await look(game, now), now);
  },

  async runDue(): Promise<void> {
    for (const game of READ_GAMES) await dayReaders.round(game).catch((err: unknown) => logger.warn({ err, game }, 'Stored days of a game not checked'));
  },
};

/** What was said of the parts of one stored day, by the place of each in the day, in words for people. */
export async function readerNotes(game: string, day: string): Promise<Map<number, string>> {
  if (!READ_GAMES.includes(game as ReadGame)) return new Map();
  const { table } = DRAWN_GAMES[game as ReadGame];
  const [row] = await sql.unsafe<Array<{ state: State; parts: Part[]; note: string }>>(
    `SELECT r.state, r.parts, r.note FROM harness.day_reads r JOIN public.${table} d ON d.day = r.day AND d.content_version = r.content_version WHERE r.game = $1 AND r.day = $2::date`, [game, day]);
  if (!row || row.state === 'old') return new Map();
  const out = new Map(row.parts.flatMap((p, i) => (p.said ? [[i, p.hard || game !== 'codenames' ? `${p.said.why}.` : `Day Judge: ${p.said.verdict}.${p.said.why ? ` ${p.said.why}` : ''}`] as const] : [])));
  if (row.state === 'person' || row.state === 'late') out.set(0, [row.state === 'late' ? `${row.note}.` : `Waits for a person: ${row.note}.`, out.get(0)].filter(Boolean).join(' '));
  return out;
}

/** By game: the coming days that are not good and that nobody has marked yet. */
export async function daysForPerson(now: Date = new Date()): Promise<Map<string, string[]>> {
  const rows = await sql<Array<{ game: string; days: string[] }>>`
    SELECT r.game, array_agg(r.day::text ORDER BY r.day) AS days FROM harness.day_reads r
     WHERE r.state = 'person' AND r.day > ${releaseDay(now)}::date
       AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = r.game AND m.shelf = 'days' AND left(m.item_id, 10) = r.day::text) GROUP BY 1`;
  return new Map(rows.map((r) => [r.game, r.days]));
}
