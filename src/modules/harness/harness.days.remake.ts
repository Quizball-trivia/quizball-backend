import { createHash, randomBytes, randomInt } from 'node:crypto';
import { noteWeak } from './harness.days.weak.js';
import { sql } from '../../db/index.js';
import { newGameKeys, type NewGameKey } from '../games/new-games.js';
import { codeOf } from '../new-games/new-games.code.js';
import { releaseDay } from '../buscaminas/buscaminas.days.js';
import { canonical } from '../pistas/pistas.seed.js';
import { tenableCalendar } from '../tenable-daily/tenable-daily.days.js';
import { givenAway } from './harness.days.cards.js';
import { DRAWN_GAMES, isDrawnGame, lockOf, longestOf, makerOf, PLAYED, played, playedDays, policy } from './harness.days.drawn.js';
import { DAYS_PER_ROUND, type JudgedItem, type MadeDay } from './harness.days.facts.js';
import { answerOn, handToJudge, hasRoom, itemId, MISTAKE, openReadingId, roomsNow, seenNow, toMake, type Said } from './harness.days.judge.js';
import { ownGame, type OwnKey } from './harness.days.own.js';
import { foursomeKey, raceRows, takenByCountries } from './harness.days.race.js';
import { betterOrder, listsAround } from './harness.days.top10.js';
import { changePlaces, heldBy } from './harness.wishes.days.js';

// Stored days nobody has played yet, made again by today's makers (scripts/remake-days.ts). HQ itself never touches a stored
// day; this is for the weeks of days that were stored before a maker got better.
//
//   plan    reads only: the days as they are, and as the maker makes them now. The plan is a file outside the repository.
//   judge   hands the new days to the Day Judge, ten at a time, and takes in his word, as HQ does for a day that is missing
//   load    puts the days he passed in place, each in one transaction with its old self in harness.replaced_days
//   undo    puts back what a plan replaced
//
// Top 10 lists are not made again: the same lists change places (harness.days.top10.ts, betterOrder). Only a day whose list
// is wrong (`other`) gets another one of those that wait, which an editor has read.
// Who Am I? and Darts 501 are planned by harness.days.own.ts: a day keeps all of itself but what is wrong.
// Football Race, Codenames and Football Draft are planned by harness.days.readers.ts: only the days that are bad.
// Friend rooms and duels keep their own copies of what they ask, so nothing of theirs changes with a day.

type Db = typeof sql;
export type RemadeGame = 'shared-player' | 'conexiones' | 'buscaminas' | 'dato-falso' | 'tenable' | 'football-race' | 'card-detective' | 'codenames' | 'draft' | OwnKey | NewGameKey;
export const REMADE_GAMES: readonly RemadeGame[] = ['shared-player', 'conexiones', 'buscaminas', 'dato-falso', 'tenable', 'football-race', 'card-detective', ...newGameKeys];

interface Stored { number: number; version: string; content: object; apart: Record<string, object> | null }
type Item = JudgedItem & { said?: Said };
/** A footballer of Who Am I? who comes in: his line in harness.day_rounds as it was read, his place in the day, and the name of the one who leaves. */
export interface Swap { place: number; id: string; at: string; out: string }
/** `beside`: the other stored days it was made to stand among (besidesOf). `from`: the day whose list comes here (Top 10 only). `word`: the very report it was made from. `state`: the judge's word on the day; one that needs none is good. */
export interface PlannedDay { day: string; before: Stored; after: MadeDay; beside?: string; from?: string; items: { before: JudgedItem[]; after: Item[] }; state: 'new' | 'reading' | 'good' | 'back'; reading?: string; swaps?: Swap[]; word?: string }
/** `rooms`: what the rooms asked when it was made: the new days repeat nothing of that. `other`: Top 10 days get lists they never had. */
export interface Plan { other?: true; id: string; game: RemadeGame; madeAt: string; rooms: string; days: PlannedDay[]; left: string[] }

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
export const georgiaDay = (now: Date): string => new Date(now.getTime() + 4 * 3_600_000).toISOString().slice(0, 10);
/** Pure: the first day that may change. Today and tomorrow never do, by the clock that is furthest ahead. */
export const firstOpenDay = (now: Date): string => addDays([releaseDay(now), georgiaDay(now)].sort()[1]!, 2);
/** So long before a day opens nothing of it changes any more: every server reads the days again within half a minute, and this leaves a person time to undo it. */
const CLEAR_MS = 3 * 3_600_000;
/**
 * Pure: the first day a mistake may still be put right in: the next one, until three hours before it opens. No player has it: the
 * games give out no day before 00:00 in Buenos Aires, not even its version (daily.calendar.ts), and a start holds the day's row and
 * compares the version (daily.service.ts), so an old copy in a server's memory never becomes a run.
 */
export const firstRepairDay = (now: Date): string => addDays(releaseDay(new Date(now.getTime() + CLEAR_MS)), 1);
/** `near`: a mistake is put right, so the next day may change too, once the owner has switched that on (harness.days.hurt.ts, TOMORROW). */
const firstFor = (now: Date, near = false): string => (near ? firstRepairDay : firstOpenDay)(now);

const COLUMNS: Partial<Record<RemadeGame, string>> = { 'football-race': 'race', codenames: 'boards', draft: 'setup' };
const formOf = (game: RemadeGame) => {
  const own = ownGame(game);
  if (own) return { own, maker: undefined, table: own.table, column: own.column, apart: undefined, lock: own.lock, label: own.label };
  if (!isDrawnGame(game)) throw new Error(`${game} has no days that can be made again`);
  const maker = makerOf(game);
  return { own, maker, table: DRAWN_GAMES[game].table, column: maker?.column ?? COLUMNS[game]!, apart: maker?.apart, lock: lockOf(game), label: DRAWN_GAMES[game].label };
};

/**
 * What a caller does in the very transaction that changes a day. `first`: a lock of his own, before all others. `guard`: asked
 * once the day's row is held; a sentence stops it. `done`: his record of the change.
 */
export interface Hooks { near?: boolean; first?: (tx: Db) => Promise<void>; guard?: (tx: Db) => Promise<string | null>; done?: (tx: Db) => Promise<void> }

/** Runs under the locks of the game's maker and seed scripts, and of answers being added to a day. */
const locked = <T>(game: RemadeGame, work: (tx: Db) => Promise<T>, first?: Hooks['first']): Promise<T> => sql.begin(async (t) => {
  const tx = t as unknown as Db;
  await tx`SET LOCAL lock_timeout = '5s'`;
  await tx`SELECT set_config('statement_timeout', ${longestOf(game)}, true)`;
  await first?.(tx);
  await tx`SELECT pg_advisory_xact_lock(hashtext(${formOf(game).lock}))`;
  await tx`SELECT pg_advisory_xact_lock(hashtext('harness_answer_adds'))`;
  await ownGame(game)?.hold?.(tx);
  return work(tx);
}) as Promise<T>;

async function storedDays(tx: Db, game: RemadeGame, from: string, to: string): Promise<Array<Stored & { day: string }>> {
  const { table, column, apart } = formOf(game);
  return tx.unsafe<Array<Stored & { day: string }>>(`
    SELECT day::text AS day, number, content_version::text AS version, ${column} AS content, ${apart ? `jsonb_build_object('${apart}', ${apart})` : 'NULL::jsonb'} AS apart
      FROM public.${table} WHERE day BETWEEN $1::date AND $2::date ORDER BY day`, [from, to]);
}

/** Days that stay out: given to a wish, or somebody tried answers or marked something there. `items`: only these puzzles of them change. */
export async function heldDays(tx: Db, game: RemadeGame, days: readonly string[], items?: readonly string[]): Promise<Map<string, string>> {
  // A Top 10 list keeps its marks and answers wherever it goes: only a wish holds its day.
  const rows = (await heldBy(tx, game, days, ownGame(game)?.finds)).filter((r) => game !== 'tenable' || r.item === null);
  return new Map(rows.filter((r) => !items || !r.item?.includes(':') || items.includes(r.item)).map((r) => [r.day, r.why]));
}
/** Pure: the puzzles two versions of a day do not share, by the name each has in HQ; undefined: they are not compared one by one. */
const changedItems = (game: RemadeGame, day: string, before: unknown, after: unknown): string[] | undefined =>
  (game === 'pistas' && Array.isArray(before) && Array.isArray(after) ? after.flatMap((x, i) => (canonical(x) === canonical(before[i]) ? [] : [itemId(day, i)])) : undefined);
/** Those, and the days somebody has played: for lists that change places. Everywhere else a day is asked for on its own (`played`), after the caller. */
async function outOfReach(tx: Db, game: RemadeGame, days: readonly string[]): Promise<Map<string, string>> {
  const out = await heldDays(tx, game, days);
  const all = [...days].sort();
  if (all.length) for (const day of await playedDays(tx, game, all[0]!, all.at(-1)!)) if (all.includes(day)) out.set(day, PLAYED);
  return out;
}

/** The stored days of a game by version, to tell whether any but this one changed: a race or a draft day is only good beside the others. */
export const versionsOf = async (tx: Db, game: RemadeGame): Promise<Map<string, string>> =>
  new Map((await tx.unsafe<Array<{ day: string; version: string }>>(`SELECT day::text AS day, content_version::text AS version FROM public.${formOf(game).table} ORDER BY day`)).map((r) => [r.day, r.version]));
export const besidesOf = (versions: ReadonlyMap<string, string>, day: string): string => createHash('md5').update([...versions].filter(([d]) => d !== day).sort(([a], [b]) => (a < b ? -1 : 1)).join()).digest('hex');

/** Pure: a race as one line, for the examples. */
const raceItems = (rows: ReadonlyArray<{ content: object }>): JudgedItem[][] => rows.map((r) => {
  const race = r.content as { racers: string[]; data: { tournament: { label: Record<string, string> } } };
  return [{ key: race.racers.join('|'), text: `${race.data.tournament.label.en}: ${race.racers.join(', ')}` }];
});

export interface PlanOptions { from: string; to: string; seed?: number; again?: boolean; other?: boolean; now?: Date; near?: boolean }
/** Reads only. `again`: also days that were made again before. `other`: a Top 10 day gets a list that waits, not one of another day. */
export async function planDays(game: RemadeGame, { from, to, seed, again = false, other = false, now = new Date(), near = false }: PlanOptions): Promise<{ plan: Plan; skipped: Map<string, string> }> {
  if (from < firstFor(now, near)) throw new Error(`Only days from ${firstFor(now, near)} on: ${near ? 'players have the others, or get them soon' : 'today and tomorrow stay as they are'}`);
  const { own, maker } = formOf(game);
  if (own) throw new Error(`Days of ${own.label} are not made anew, only put right (harness.days.own.ts)`);
  const stored = await storedDays(sql, game, from, to);
  const skipped = await (game === 'tenable' && !other ? outOfReach : heldDays)(sql, game, stored.map((s) => s.day));
  if (!again && game !== 'tenable') {
    const done = await sql<Array<{ day: string; version: string }>>`SELECT day::text AS day, new_version::text AS version FROM harness.replaced_days WHERE game = ${game} AND undone_at IS NULL`;
    for (const s of stored) if (done.some((d) => d.day === s.day && d.version === s.version)) skipped.set(s.day, 'made again already');
  }
  const open = stored.filter((s) => !skipped.has(s.day));
  const days = open.map((s) => s.day);
  const plan: Plan = { id: `${game}-${now.toISOString().slice(0, 19)}-${randomBytes(3).toString('hex')}`, game, madeAt: now.toISOString(), rooms: maker ? await roomsNow(sql, maker) : '', days: [], left: [] };
  if (days.length === 0) return { plan, skipped };
  const itemsOf = async (rows: Array<Pick<MadeDay, 'day' | 'content' | 'apart'>>) => (maker ? maker.items(sql, rows) : raceItems(rows));
  const itemsBefore = await itemsOf(open.map((s) => ({ day: s.day, content: s.content, ...(s.apart && { apart: s.apart }) })));
  const at = new Map(open.map((s, i) => [s.day, { before: { number: s.number, version: s.version, content: s.content, apart: s.apart }, items: itemsBefore[i]! }]));

  if (game === 'tenable' && !other) {
    const lists = await listsAround(sql, days[0]!, days.at(-1)!);
    for (const [day, src] of [...betterOrder(days, lists, seed ?? randomInt(0, 0x1_0000_0000))].sort()) {
      const [here, there] = [at.get(day)!, at.get(src)!];
      plan.days.push({ day, from: src, before: here.before, after: { day, number: tenableCalendar.dayNumber(day), contentVersion: Number(there.before.version), content: there.before.content }, items: { before: here.items, after: there.items }, state: 'good' });
    }
    return { plan, skipped };
  }

  let next = seed;
  const seedOf = () => (next === undefined ? randomInt(0, 0x1_0000_0000) : (next = (next + 7919) >>> 0));
  if (game === 'tenable') plan.other = true;
  const { avoid, kept } = maker && !plan.other ? await toMake(sql, game, maker, days) : { avoid: undefined, kept: undefined };
  // A stored race stays rather than give way to one the day readers would call bad; and it is made to stand beside the races of now.
  const versions = maker ? null : await versionsOf(sql, game);
  const made: MadeDay[] = maker ? await maker.rows(sql, days, maker.today?.(now) ?? releaseDay(now), seedOf, avoid, kept) : await raceRows(sql, days, seedOf, undefined, true);
  const items = await itemsOf(made);
  for (const [i, after] of made.entries()) {
    const here = at.get(after.day)!;
    const mine = items[i]!.map((item, n): Item => { const said = kept?.get(after.day)?.said.get(item.text); return said ? { ...item, said: { ...said, id: itemId(after.day, n) } } : item; });
    plan.days.push({ day: after.day, before: here.before, after, ...(versions && { beside: besidesOf(versions, after.day) }), items: { before: here.items, after: mine }, state: maker && !plan.other ? 'new' : 'good' });
    versions?.set(after.day, String(after.contentVersion));
  }
  plan.left = days.filter((d) => !made.some((m) => m.day === d));
  return { plan, skipped };
}

/** Takes in the judge's answers and hands him the next days. Changes the plan it is given; the caller keeps it. `mistake`: today's facts call the stored day wrong. */
export async function judgeDays(plan: Plan, now: Date = new Date(), mistake = false): Promise<string> {
  const { maker } = formOf(plan.game);
  if (!maker || plan.game === 'tenable') return 'Nothing to read: these days need no judge';
  return locked(plan.game, async (tx) => {
    if ((await policy(tx, `days.${plan.game}.store`)) !== true) return 'HQ is switched off for this game, and with it the judge';
    for (const id of new Set(plan.days.flatMap((d) => (d.state === 'reading' ? [d.reading!] : [])))) {
      const mine = plan.days.filter((d) => d.state === 'reading' && d.reading === id);
      const word = await answerOn(tx, plan.game, id, mine.map((d) => ({ day: d.day, row: d.after, items: d.items.after })));
      if (word === 'waits') return `The judge is still reading ${mine.length} days`;
      for (const d of mine) d.state = word === 'failed' ? 'new' : word.good.includes(d.day) ? 'good' : 'back';
    }
    const next = plan.days.filter((d) => d.state === 'new' && d.day >= firstFor(now, mistake)).slice(0, DAYS_PER_ROUND);
    if (next.length === 0) return 'Every day has been read';
    if (!(await hasRoom(tx, plan.game, mistake))) return `The judge is reading other days of this game, or read enough today: ${next.length} or more days still wait`;
    const passed = await handToJudge(tx, plan.game, releaseDay(now), next.map((d) => d.after), next.map((d) => d.items.after), { kept: new Map(), seen: `${mistake ? MISTAKE : ''}${await seenNow(tx, maker)}` });
    const id = passed.length ? undefined : (await openReadingId(tx, plan.game)) ?? undefined;
    for (const d of next) { d.state = passed.length ? 'good' : 'reading'; if (id) d.reading = id; }
    return passed.length ? `${next.length} days hold nothing the judge has not read` : `The judge got ${next.length} days to read (${next[0]!.day} to ${next.at(-1)!.day})`;
  });
}

/** Asked again once a transaction holds its locks: a wait can run past midnight. */
const tooNear = (day: string, now?: Date, near?: boolean): boolean => day < firstFor(now ?? new Date(), near);
const tooLate = (near?: boolean): string => (near ? 'too late: players have this day, or get it soon' : 'too late: today and tomorrow stay as they are');
class TooLate extends Error {}
/** The last thing before the commit: any row written before may have been waited for past midnight, and then all of it is taken back. */
const stillFar = (day: string, now?: Date, near?: boolean): void => { if (tooNear(day, now, near)) throw new TooLate(); };
const orTooLate = <T>(late: () => T) => (error: unknown): T => { if (error instanceof TooLate) return late(); throw error; };

const STRAYED = 'what the game plays that day was changed by hand since: look at it by hand';
export type Outcome = { day: string; done: boolean; why: string };
const event = (tx: Db, message: string) => tx`INSERT INTO harness.events (type, level, message) VALUES ('day_build', 'info', ${message.slice(0, 1000)})`;

const liveVersion = async (tx: Db, table: string, day: string): Promise<string | undefined> =>
  (await tx.unsafe<Array<{ version: string }>>(`SELECT content_version::text AS version FROM public.${table} WHERE day = $1::date FOR UPDATE`, [day]))[0]?.version;

/** Rows about one day in other tables: what HQ had read of it, and what the maker's `stored` writes. */
const besides = (game: RemadeGame): Array<{ table: string; where: string }> => [
  { table: 'harness.quality_readings', where: `game = '${game}' AND shelf = 'days' AND left(item_id, 10) = $1` },
  ...(game === 'dato-falso' ? [{ table: 'public.dato_falso_ledger', where: `side = 'daily' AND day = $1::date` }] : []),
  ...(game === 'conexiones' ? [{ table: 'public.conexiones_ledger', where: `side = 'daily' AND day = $1::date` }] : []),
  // The day as the game itself reads it.
  ...(game === 'card-detective' ? [{ table: 'public.daily_card_detective_sets', where: 'challenge_day = $1::date' }] : []),
];
/** Takes those rows out and returns them, by table, as text the database wrote: a date read here would lose its last digits. */
async function takeOut(tx: Db, game: RemadeGame, day: string, items?: readonly string[]): Promise<string> {
  const parts: string[] = [];
  for (const { table, where } of besides(game)) {
    // What was read of a puzzle that stays holds on.
    const some = items && table === 'harness.quality_readings';
    const [row] = await tx.unsafe<Array<{ rows: string }>>(`WITH old_rows AS (DELETE FROM ${table} WHERE ${where}${some ? ' AND item_id = ANY($2::text[])' : ''} RETURNING *) SELECT coalesce(jsonb_agg(to_jsonb(old_rows.*)), '[]')::text AS rows FROM old_rows`, some ? [day, [...items]] : [day]);
    parts.push(`${JSON.stringify(table)}: ${row!.rows}`);
  }
  return `{${parts.join(', ')}}`;
}

/** Writes one content over another under the day's own number. */
async function put(tx: Db, game: RemadeGame, row: MadeDay): Promise<void> {
  const { table, column } = formOf(game);
  const columns = [[column, row.content] as const, ...Object.entries(row.apart ?? {})];
  await tx.unsafe(`UPDATE public.${table} SET content_version = $2, ${columns.map(([c], i) => `${c} = $${i + 3}::text::jsonb`).join(', ')} WHERE day = $1::date`, [row.day, row.contentVersion, ...columns.map(([, v]) => JSON.stringify(v))]);
}

const keepOld = async (tx: Db, plan: Plan, d: PlannedDay, kept = '{}') => {
  const { table, column, apart } = formOf(plan.game);
  await tx.unsafe(`
    INSERT INTO harness.replaced_days (game, day, number, content_version, content, apart, kept, new_version, plan)
    SELECT $1, day, number, content_version, ${column}, ${apart ? `jsonb_build_object('${apart}', ${apart})` : 'NULL'}, $3::text::jsonb, $4, $5 FROM public.${table} WHERE day = $2::date`, [plan.game, d.day, kept, d.after.contentVersion, plan.id] as never[]);
};

/** Puts up to `limit` good days in their place. A day that is done, or that somebody changed since, is left alone, so it can be run again and again. */
export async function loadDays(plan: Plan, limit: number, now?: Date, hooks: Hooks = {}): Promise<Outcome[]> {
  const wrong = plan.days.find((d) => d.after.day !== d.day);
  if (wrong) throw new Error(`The plan writes ${wrong.day} over ${wrong.after.day}: plan it again`);
  // Dates are compared as words, and the database also reads other ways to write one.
  const odd = plan.days.find((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d.day));
  if (odd) throw new Error(`The plan has a date that is not written as YYYY-MM-DD: ${odd.day}`);
  if (plan.game === 'tenable' && !plan.other) return loadOrder(plan, now);
  const { own, maker, table, label } = formOf(plan.game);
  const out: Outcome[] = [];
  const say = (day: string, why: string, done = false) => { out.push({ day, done, why }); };
  for (const d of plan.days) {
    if (out.filter((o) => o.done).length >= limit) break;
    if (d.state !== 'good') { say(d.day, d.state === 'back' ? 'sent back by the judge: plan it again' : 'not read by the judge yet'); continue; }
    await locked(plan.game, async (tx) => {
      const live = await liveVersion(tx, table, d.day);
      if (tooNear(d.day, now, hooks.near)) return say(d.day, tooLate(hooks.near));
      if (live === String(d.after.contentVersion)) return say(d.day, 'in place already');
      if (live !== d.before.version) return say(d.day, 'changed since it was planned: plan it again');
      const items = changedItems(plan.game, d.day, d.before.content, d.after.content);
      const held = (await heldDays(tx, plan.game, [d.day], items)).get(d.day);
      if (held) return say(d.day, held);
      const [undone] = await tx`SELECT 1 FROM harness.replaced_days WHERE game = ${plan.game} AND day = ${d.day} AND plan <> ${plan.id} AND undone_at > ${plan.madeAt}::timestamptz LIMIT 1`;
      if (undone) return say(d.day, 'a person put it back since it was planned');
      if (maker && (await roomsNow(tx, maker)) !== plan.rooms) return say(d.day, 'the friend rooms or duels ask something new since: plan it again');
      if (d.beside && d.beside !== besidesOf(await versionsOf(tx, plan.game), d.day)) return say(d.day, 'other days changed since: plan it again');
      if ((plan.other || codeOf(plan.game) || maker?.countries) && (await maker?.spoilt?.(tx, [d.after]))?.has(d.day)) return say(d.day, `${plan.other ? 'its list was changed or given' : 'something of it was given'} to another day since: plan it again`);
      if (plan.game === 'card-detective' && (await maker!.spoilt!(tx, [d.after])).has(d.day)) return say(d.day, 'one of its cards was switched off or given to another day since: plan it again');
      if (plan.game === 'card-detective' && (await policy(tx, `days.${plan.game}.store`)) !== true) return say(d.day, 'HQ is switched off for this game');
      if (plan.game === 'football-race' && (await takenByCountries(tx)).includes(foursomeKey((d.after.content as { racers: string[] }).racers))) return say(d.day, 'a country has raced these four since: plan it again');
      if (await maker?.strays?.(tx, d.day)) return say(d.day, STRAYED);
      // The caller is asked first: one of them writes down for himself that a day was played.
      const stop = (await hooks.guard?.(tx)) ?? (await played(tx, plan.game, d.day)) ?? (await own?.guard(tx, d));
      if (stop) return say(d.day, stop);
      await keepOld(tx, plan, d, await takeOut(tx, plan.game, d.day, items));
      await put(tx, plan.game, d.after);
      if (d.after.weak) await noteWeak(tx, plan.game, d.day, d.after.contentVersion, d.after.weak);
      await maker?.stored?.(tx, d.after);
      await own?.stored(tx, plan.id, d);
      await hooks.done?.(tx);
      stillFar(d.day, now, hooks.near);
      return true;
    }, hooks.first).then((done) => { if (done === true) say(d.day, 'made again', true); }, orTooLate(() => say(d.day, tooLate(hooks.near))));
  }
  const done = out.filter((o) => o.done);
  if (done.length) await event(sql, `${label}: ${done.length} stored day${done.length === 1 ? '' : 's'} made again (${done[0]!.day} to ${done.at(-1)!.day}), plan ${plan.id}`);
  return out;
}

/** Whether a day is, letter for letter, what it was before this plan. */
export async function isBack(tx: Db, game: RemadeGame, id: string, day: string): Promise<boolean> {
  const { table, column, apart } = formOf(game);
  return (await tx.unsafe(`
    SELECT 1 FROM harness.replaced_days r JOIN public.${table} d ON d.day = r.day
     WHERE r.game = $1 AND r.plan = $2 AND r.day = $3::date AND r.undone_at IS NOT NULL
       AND d.number = r.number AND d.content_version = r.content_version AND d.${column} = r.content ${apart ? `AND jsonb_build_object('${apart}', d.${apart}) = r.apart` : ''}`, [game, id, day])).length > 0;
}

/** The stored lists of a plan change places, one pair at a time; stopped halfway, the next run goes on. */
async function follow(game: RemadeGame, want: ReadonlyMap<string, string>, write: boolean, now?: Date): Promise<number> {
  const { maker, table } = formOf(game);
  const days = [...want.keys()].sort();
  let moves = 0;
  const farEnough = () => { if (tooNear(days[0]!, now)) throw new Error(`${days[0]} is too near: today and tomorrow stay as they are`); };
  for (const day of days) {
    moves += await locked(game, async (tx) => {
      const live = new Map((await tx.unsafe<Array<{ day: string; version: string }>>(`SELECT day::text AS day, content_version::text AS version FROM public.${table} WHERE day = ANY($1::date[]) ORDER BY day FOR UPDATE`, [days])).map((r) => [r.day, r.version]));
      farEnough();
      if ([...live.values()].sort().join() !== [...want.values()].sort().join()) throw new Error('The stored lists changed since it was planned: plan it again');
      if (live.get(day) === want.get(day)) return 0;
      const held = await outOfReach(tx, game, days);
      if (held.size) throw new Error(`${[...held].map(([d, why]) => `${d}: ${why}`).join('; ')}: plan it again`);
      if (!write) return 0;
      const src = days.find((d) => live.get(d) === want.get(day))!;
      await changePlaces(tx, game, table, day, src, maker?.moved && ((a, b) => maker.moved!(tx, a, b)));
      // Again as the last thing: an error takes this change back.
      farEnough();
      return 1;
    });
  }
  return moves;
}

async function loadOrder(plan: Plan, now?: Date): Promise<Outcome[]> {
  if (plan.days.length === 0) return [];
  if (tooNear(plan.days[0]!.day, now)) throw new Error(`${plan.days[0]!.day} is too near: today and tomorrow stay as they are. Plan it again`);
  await locked(plan.game, async (tx) => {
    const [had] = await tx<Array<{ undone: boolean }>>`SELECT undone_at IS NOT NULL AS undone FROM harness.replaced_days WHERE plan = ${plan.id} LIMIT 1`;
    if (had?.undone) throw new Error('This plan was undone: plan it again');
    if (had) return;
    for (const d of plan.days) {
      if ((await liveVersion(tx, 'tenable_days', d.day)) !== d.before.version) throw new Error(`${d.day} changed since it was planned: plan it again`);
      await keepOld(tx, plan, d);
    }
  });
  const moves = await follow(plan.game, new Map(plan.days.map((d) => [d.day, String(d.after.contentVersion)])), true, now);
  if (moves) await event(sql, `${formOf(plan.game).label}: ${plan.days.length} stored lists put in a better order (${plan.days[0]!.day} to ${plan.days.at(-1)!.day}), plan ${plan.id}`);
  return plan.days.map((d) => ({ day: d.day, done: moves > 0, why: moves > 0 ? `has the list of ${d.from}` : 'in place already' }));
}

/** Puts back what a plan replaced, but for days that are too near or changed again since. `write` false: only says what it would do. */
export async function undoPlan(game: RemadeGame, id: string, write: boolean, now?: Date, hooks: Hooks = {}): Promise<Outcome[]> {
  const { own, maker, table, column, label } = formOf(game);
  const old = await sql<Array<Stored & { id: string; day: string; new_version: string }>>`
    SELECT id::text AS id, day::text AS day, number, content_version::text AS version, content, apart, new_version::text AS new_version
      FROM harness.replaced_days WHERE game = ${game} AND plan = ${id} AND undone_at IS NULL ORDER BY day`;
  if (old.length === 0) return [];
  const out: Outcome[] = [];
  // The lists of an order are all still there; a list that came from outside takes the way of every other game.
  if (game === 'tenable' && old.some((o) => old.some((x) => x.version === o.new_version))) {
    if (tooNear(old[0]!.day, now)) throw new Error(`${old[0]!.day} is too near: today and tomorrow stay as they are. Plan a new order instead`);
    // The lists of a plan only change places, so a later plan of the same days leaves the same set of versions behind.
    const [later] = await sql<Array<{ plan: string }>>`
      SELECT plan FROM harness.replaced_days WHERE game = ${game} AND plan <> ${id} AND undone_at IS NULL AND id > ${old[0]!.id}::bigint AND day = ANY(${old.map((o) => o.day)}::date[]) LIMIT 1`;
    if (later) throw new Error(`Plan ${later.plan} moved the same lists later: undo that one first`);
    await follow(game, new Map(old.map((o) => [o.day, o.version])), write, now);
    if (write) await sql`UPDATE harness.replaced_days SET undone_at = now() WHERE game = ${game} AND plan = ${id} AND undone_at IS NULL`;
    out.push(...old.map((o) => ({ day: o.day, done: true, why: 'its old list is back' })));
  } else {
    for (const o of old) {
      out.push(await locked(game, async (tx): Promise<Outcome> => {
        const live = await liveVersion(tx, table, o.day);
        if (tooNear(o.day, now, hooks.near)) return { day: o.day, done: false, why: tooLate(hooks.near) };
        if (live !== o.new_version) return { day: o.day, done: false, why: 'changed again since' };
        const [here] = own ? await tx.unsafe<Array<{ content: object }>>(`SELECT ${column} AS content FROM public.${table} WHERE day = $1::date`, [o.day]) : [];
        const items = changedItems(game, o.day, here?.content, o.content);
        const held = (await heldDays(tx, game, [o.day], items)).get(o.day);
        const gone = game === 'card-detective' && (await givenAway(tx, o.id, o.day, o.content)) ? 'one of its old cards was given to another day since' : undefined;
        const raced = game === 'football-race' && (await takenByCountries(tx)).includes(foursomeKey((o.content as { racers: string[] }).racers)) ? 'a country has raced its old four since, and their answers are public once that day is over: it stays as it is' : undefined;
        const given = maker?.countries && (await maker.spoilt?.(tx, [{ day: o.day, number: o.number, contentVersion: Number(o.version), content: o.content }]))?.has(o.day) ? 'something of its old self was shown in a country since, or does not count any more: it stays as it is' : undefined;
        const stop = held ?? gone ?? raced ?? given ?? (own?.back && here ? await own.back(tx, here.content, o.content) : null) ?? ((await maker?.strays?.(tx, o.day)) ? STRAYED : null) ?? (await hooks.guard?.(tx)) ?? (await played(tx, game, o.day));
        if (stop) return { day: o.day, done: false, why: stop };
        if (!write) return { day: o.day, done: true, why: 'its old self is back' };
        await takeOut(tx, game, o.day, items);
        await put(tx, game, { day: o.day, number: o.number, contentVersion: Number(o.version), content: o.content, ...(o.apart && { apart: o.apart }) });
        for (const { table: other } of besides(game)) await tx.unsafe(`INSERT INTO ${other} SELECT x.* FROM harness.replaced_days r, jsonb_populate_recordset(NULL::${other}, r.kept->'${other}') AS x WHERE r.id = $1`, [o.id]);
        // Its cards are given out again from now on: the undo of another day asks since when.
        if (game === 'card-detective') await tx`UPDATE daily_card_detective_sets SET created_at = now() WHERE challenge_day = ${o.day}::date`;
        await tx`UPDATE harness.replaced_days SET undone_at = now() WHERE id = ${o.id}`;
        await own?.undone?.(tx, id, o.day);
        await hooks.done?.(tx);
        stillFar(o.day, now, hooks.near);
        return { day: o.day, done: true, why: 'its old self is back' };
      }, hooks.first).catch(orTooLate((): Outcome => ({ day: o.day, done: false, why: tooLate(hooks.near) }))));
    }
  }
  const done = out.filter((o) => o.done);
  if (write && done.length) await event(sql, `${label}: ${done.length} remade day${done.length === 1 ? '' : 's'} put back as before (${done[0]!.day} to ${done.at(-1)!.day}), plan ${id}`);
  return out;
}
