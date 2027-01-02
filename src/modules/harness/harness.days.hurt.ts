import { createHash } from 'node:crypto';
import { sql, withStatementTimeout } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { ConflictError } from '../../core/errors.js';
import { releaseDay } from '../buscaminas/buscaminas.days.js';
import { makerOf, played, policy } from './harness.days.drawn.js';
import { factsInUse, type DayMaker, type Held } from './harness.days.facts.js';
import { minutoWrongNow } from './harness.days.minuto.check.js';
import { FOOTBALL_RACE, raceReleases, raceWrongNow } from './harness.days.race.js';
import { correctCountryDays, lookAtCountryDays, type FoundDays, type HeldGame } from './harness.days.out.js';
import { HELD_PAIRS } from './harness.days.pairs.countries.js';
import { HELD_RACES } from './harness.days.race.countries.js';
import { HELD_TOP10 } from './harness.days.top10.countries.js';
import { ownGame } from './harness.days.own.js';
import { firstOpenDay, firstRepairDay, georgiaDay, isBack, judgeDays, loadDays, planDays, undoPlan, type Hooks, type Plan, type RemadeGame } from './harness.days.remake.js';
import { faultWords, isFactGame, saidOf } from './harness.fact-days.js';
import { listInUse, listOf } from './harness.lists.js';
import { gaveWay } from './harness.rounds.js';

// Old mistakes in stored days. A day is true when it is made, but it waits for weeks, and meanwhile a fact, a name or a list
// is corrected. Every night the stored days still to come are held against the facts of today (each maker's `wrongNow`).
// What is wrong is shown in HQ; "Make again" sends that day alone through the remake (harness.days.remake.ts), with
// the Day Judge and with undo. Today and a day somebody played are never touched. Tomorrow is put right too, until three hours
// before it opens (firstRepairDay), but only with days.hurt.tomorrow on: a server from before it would take such a day and give it up.
//
// With hurt.auto on HQ asks by itself, once every game was looked at that night and no look failed: for all of the next
// SOON_DAYS days the same night, for three later ones a day. Until then nothing it asked for earlier goes on either. When more than hurt.most days are called wrong at once, the facts are wrong and not the days: then it
// changes nothing and an alarm asks a person to look (harness.output.ts). A person can still ask for a day.
//
// Who Am I? and Darts 501 have no maker here: their days keep everything but what is wrong (harness.days.own.ts). What only the
// football database knows its machine says every night (harness.fact-days.ts).
//
// The countries' own days (Played for Both, Top 10, Horserace) are looked at in the same night, under the same switch and after the same looks, and count against
// the same limit. Nobody has to ask for them: such a day is taken out or made anew at once, for the world's day stands behind it.
//
// `now` is given by tests only. Without it every step reads the clock itself, also inside the transaction that changes a
// day: what began before midnight must not change what is tomorrow by then.

type Db = typeof sql;
const REMAKES: readonly RemadeGame[] = ['shared-player', 'conexiones', 'buscaminas', 'dato-falso', 'football-race', 'pistas', 'darts501'];
/** Looked at too, but not made here: a person gives a Top 10 day another list, and What Minute? days come out of the Day Builder. */
const GAMES: readonly string[] = [...REMAKES, 'tenable', 'minuto'];
/** Daily games on the Play page whose stored days nothing here can hold against facts. */
const WITHOUT: string[] = [];
type Checked = Pick<DayMaker, 'label' | 'table' | 'column' | 'apart' | 'wrongNow'>;
/** Its days are cut out of stored numbers, so it has no maker like the others, and no judge reads them. */
const RACE: Checked = { label: FOOTBALL_RACE.label, table: FOOTBALL_RACE.table, column: 'race', wrongNow: raceWrongNow };
const MINUTO: Checked = { label: 'What Minute?', table: 'minuto_days', column: 'goals', wrongNow: minutoWrongNow };
const checkOf = (game: string): Checked | undefined => {
  if (game === 'football-race') return RACE;
  if (game === 'minuto') return MINUTO;
  return ownGame(game) ?? makerOf(game);
};
/** The switch that lets HQ change the stored days of a game by itself. */
const storeOf = (game: string): string => ownGame(game)?.store ?? `days.${game}.store`;
export const canRemake = (game: string): game is RemadeGame => (REMAKES as readonly string[]).includes(game);

/** The quiet hours, Georgia time; one game a round, so no round is heavy. */
const HOURS = { from: 4, to: 10 };
const RETRY_AFTER_HOURS = 2;
/** Days worked on in one round. */
const STEPS = 3;
const TRIES = 3;
const GIVE_UP_HOURS = 48;
/** Days this near are all made again the night they are found; of the later ones so many a day. */
const SOON_DAYS = 10;
const AUTO_A_DAY = 3;
/** More days than this called wrong at once, when hurt.most does not say otherwise: then it is the facts. */
const MOST_AT_ONCE = 25;
const DONE_SHOWN_DAYS = 14;
const MOST_SHOWN = 200;
/** The nearest stored days of a game that are looked at: the others have their turn as they come nearer. */
const MOST_DAYS = 60;
const MOST_LINES = 12;

const LOOKS = 'hurt.looks';
/** `at`, `days`: the last look that worked. `unseen`: puzzles it could not compare in full, said in HQ, so that no mistake found is not read as all right. `failed`: since then one did not. `broke`: the last one that did not, also when a later one worked. */
interface Looked { at?: string; days?: number; /** Only of countries' days: how many of them were wrong. */ wrong?: number; unseen?: number; unread?: number; failed?: string; broke?: string }
export type HurtState = 'found' | 'asked' | 'done' | 'person' | 'gone';
interface Hurt { batch: string | null; fact: string | null; game: string; day: string; version: string; claim: string; by: string | null; hash: string | null; tries: number; note: string; plan: Plan | null; late: boolean }
export interface HurtBoard {
  auto: boolean;
  without: string[];
  /** All days this near are made again the same night, and of the later ones so many a day. */
  soonDays: number;
  aDay: number;
  /** Too many days are called wrong at once: HQ changes none by itself until a person has looked. */
  stopped: { days: number; most: number } | null;
  /** HQ does nothing by itself: the look at these games failed tonight, or has not been yet. Null: every look worked, or it is switched off. */
  tonight: Tonight | null;
  /** `unseen`: how many `parts` of those days could be held against nothing sure. `unread`: days the football database's machine has said nothing about. */
  games: Array<{ game: string; label: string; remake: boolean; /** HQ changes its days without anybody asking. */ byItself: boolean; lookedAt: string | null; days: number; unseen: number; parts: 'puzzle' | 'clue' | 'number'; unread: number; failed: boolean }>;
  /** How many more days with a mistake there are than are shown. */
  more: number;
  days: Array<{ game: string; label: string; day: string; version: string; plan: string | null; what: string[]; state: HurtState; note: string; foundAt: string; canRemake: boolean; canUndo: boolean }>;
}

/** Off until no server runs that thinks tomorrow is too near. */
const TOMORROW = 'days.hurt.tomorrow';
const setting = async (db: Db, key: string): Promise<unknown> => (await db<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${key}`)[0]?.value;
const tomorrowOn = async (db: Db): Promise<boolean> => (await setting(db, TOMORROW)) === true;
/** The first day HQ may put right now. */
const firstDay = async (db: Db, now?: Date): Promise<string> => ((await tomorrowOn(db)) ? firstRepairDay : firstOpenDay)(now ?? new Date());
const AUTO = 'HQ';
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export interface TooMany { days: number; most: number; games: Array<{ label: string; days: number }> }
/** The games with countries' days. Their looks stand in the same record as the games' own, each under its label. */
const COUNTRIES: readonly HeldGame[] = [HELD_PAIRS, HELD_TOP10, HELD_RACES];
const lookOf = (g: HeldGame): string => `${g.game}.countries`;
/** The days still to come that the facts call wrong and nobody has decided on. */
const undecided = (db: Db, from: string) => db`(state = 'asked' OR (state = 'found' AND asked_at IS NULL)) AND day >= ${from}::date`;
/** Those days, the countries' of this night with them, when there are too many of them to be true; else null. `found`: what a look at the countries has just counted and not yet written down. */
export async function tooMany(db: Db, now?: Date, found: ReadonlyMap<string, number> = new Map()): Promise<TooMany | null> {
  const said = await setting(db, 'hurt.most');
  const most = typeof said === 'number' ? said : MOST_AT_ONCE;
  const rows = await db<Array<{ game: string; n: number }>>`
    SELECT game, count(DISTINCT day)::int AS n FROM harness.hurt_days WHERE ${undecided(db, await firstDay(db, now))} GROUP BY game ORDER BY n DESC, game`;
  const seen = await looks(db);
  const own = COUNTRIES.flatMap((g) => {
    const last = seen[lookOf(g)];
    const wrong = found.get(lookOf(g)) ?? (inNight(last?.at, now ?? new Date()) ? last?.wrong : 0);
    return wrong ? [{ label: g.label, days: wrong }] : [];
  });
  const games = [...rows.map((r) => ({ label: checkOf(r.game)?.label ?? r.game, days: r.n })), ...own];
  const days = games.reduce((n, r) => n + r.days, 0);
  return days > most ? { days, most, games } : null;
}

const SAME_FACT = 'hurt.same_fact';
/** The games made here whose check says which fact is wrong. Only these know hurt.same_fact: all others go on as without it. */
const WITH_FACTS: readonly RemadeGame[] = ['shared-player', 'conexiones', 'pistas', 'darts501'];
/** With fewer days looked at than this a share says nothing: one of three is a third. */
const SHARE_FROM = 8;
const MOST_FAULTS = 3;
export interface FactStop { game: string; label: string; why: string }
/** With hurt.same_fact on: the games whose mistakes are too many of their days, or of too many kinds. Each stops for itself. */
export async function factStops(db: Db, now?: Date): Promise<FactStop[]> {
  if ((await setting(db, SAME_FACT)) !== true) return [];
  const games = (await storesOn(db)).filter((g) => WITH_FACTS.includes(g));
  const rows = await db<Array<{ game: string; n: number; faults: number }>>`
    SELECT game, count(DISTINCT day)::int AS n,
           (count(DISTINCT fact_key) + coalesce(sum(greatest(1, cardinality(what))) FILTER (WHERE fact_key IS NULL), 0))::int AS faults
      FROM harness.hurt_days WHERE game = ANY(${db.array(games)}::text[]) AND ${undecided(db, await firstDay(db, now))} GROUP BY game ORDER BY game`;
  const seen = await looks(db);
  return rows.flatMap(({ game, n, faults }) => {
    const days = seen[game]?.days ?? 0;
    const label = checkOf(game)?.label ?? game;
    if (days >= SHARE_FROM && 4 * n > days) return [{ game, label, why: `${label}: ${n} of ${days} stored days are called wrong, more than a quarter` }];
    return faults > MOST_FAULTS ? [{ game, label, why: `${label}: ${faults} different mistakes stand in its stored days at once` }] : [];
  });
}

/** Pure: when the night a moment belongs to began. It lasts until the next one: what was looked at in it holds for the whole day. */
const nightOf = (at: Date): number => {
  const from = Date.parse(`${georgiaDay(at)}T00:00:00Z`) + (HOURS.from - 4) * 3_600_000;
  return at.getTime() < from ? from - 86_400_000 : from;
};
const inNight = (then: string | undefined, at: Date): boolean => !!then && Date.parse(then) >= nightOf(at);
export interface Tonight { failed: string[]; left: string[] }
/** Pure: the games whose look failed tonight, and those that have not had one; null when every look worked. One that failed first and worked later counts as failed until the next night. */
export function lacking(seen: Record<string, Looked>, at: Date): Tonight | null {
  const failed = GAMES.filter((g) => inNight(seen[g]?.failed, at) || inNight(seen[g]?.broke, at));
  const left = GAMES.filter((g) => !failed.includes(g) && !inNight(seen[g]?.at, at));
  return failed.length + left.length ? { failed, left } : null;
}

export interface Blind { game: string; label: string; unread: number; days: number }
/**
 * Pure: the games whose last look could hold most of their stored days against nothing, because the football database's machine
 * said nothing about them (harness.fact-days.ts). No old mistake of theirs can be found then: quiet is not "all right". It stands
 * until a newer look is better, so a night without a look does not clear it.
 */
export function blindLooks(seen: Record<string, Looked>): Blind[] {
  return GAMES.flatMap((game) => {
    const l = seen[game];
    const days = l?.days ?? 0, unread = l?.unread ?? 0;
    return l?.at && days > 0 && 2 * unread >= days ? [{ game, label: checkOf(game)?.label ?? game, unread, days }] : [];
  });
}
export interface Unlooked { game: string; label: string; failed: boolean }
/** Pure: after the quiet hours, the games whose look failed tonight or did not come at all. Before then nothing is late yet. */
export function unlookedGames(seen: Record<string, Looked>, at: Date): Unlooked[] {
  const hour = (at.getUTCHours() + 4) % 24;
  if (hour < HOURS.to) return [];
  const lacks = lacking(seen, at);
  if (!lacks) return [];
  return [...lacks.failed.map((game) => ({ game, failed: true })), ...lacks.left.map((game) => ({ game, failed: false }))].map((g) => ({ ...g, label: checkOf(g.game)?.label ?? g.game }));
}
export const blindGames = async (db: Db, now?: Date): Promise<{ blind: Blind[]; unlooked: Unlooked[] }> => {
  const seen = await looks(db);
  return { blind: blindLooks(seen), unlooked: unlookedGames(seen, now ?? new Date()) };
};

/** `why`: HQ may not make days of this game again by itself now. `waits`: only until every game was looked at. */
interface Stop { why: string; waits?: true }
/** Null: it may. In a transaction the switches and the looks stay as they were read until it ends. */
const whyNot = async (db: Db, game: string, now?: Date): Promise<Stop | null> => {
  if ((await policy(db, 'hurt.auto')) !== true || (await policy(db, storeOf(game))) !== true) return { why: 'HQ asked for this day by itself and was switched off meanwhile' };
  const many = await tooMany(db, now);
  if (many) return { why: `HQ asked for this day by itself, but ${many.days} days are called wrong at once: a person has to look at the facts first` };
  const stop = (await factStops(db, now)).find((s) => s.game === game);
  if (stop) return { why: `${stop.why}. A person has to look at the facts first` };
  const lacks = lacking(((await policy(db, LOOKS)) as Record<string, Looked> | undefined) ?? {}, now ?? new Date());
  return lacks && { waits: true, why: lacks.failed.length ? 'It waits for the next night: not every game could be looked at tonight' : 'It waits until every game was looked at tonight' };
};

type Read = { day: string; version?: string; content: object; apart?: Record<string, object> | null };
/** These days of a game held against today's facts: by the game's own check, and by what the football database's machine said of them. */
async function against(db: Db, game: string, rows: readonly Read[], now: Date = new Date()): Promise<Held> {
  const own = await checkOf(game)!.wrongNow!(db, rows.map(({ apart, ...r }) => ({ ...r, ...(apart && { apart }) })), releaseDay(now), now);
  // The check of Darts 501 reads those words itself.
  if (game === 'darts501' || !isFactGame(game)) return own;
  const said = await saidOf(db, game, rows, now);
  const wrong = new Map(own.wrong);
  for (const [day, { wrong: faults }] of said) if (faults.length) wrong.set(day, [...(wrong.get(day) ?? []), ...faults.map(faultWords)]);
  return { ...own, wrong };
}

const factOf = (game: string, day: string, { wrong, factKeys }: Held) =>
  wrong.get(day)?.length === 1 && factKeys?.has(day) ? createHash('sha256').update(JSON.stringify([game, factKeys.get(day)])).digest('hex') : null;

/** The releases of the facts both are held against, the old day and the new one: a new race can be of another tournament. */
export const factsOf = async (db: Db, game: Exclude<RemadeGame, 'pistas' | 'darts501'>, { before, after }: { before: { content: object }; after: { content: object } }, held = false): Promise<string> =>
  game === 'football-race' ? raceReleases(db, [before.content, after.content]) : factsInUse(db, await (game === 'shared-player' ? listOf(db, game) : listInUse(db)), held);

/** What `unseen` counts, where it is not whole puzzles. */
const PARTS: Readonly<Record<string, 'clue' | 'number'>> = { pistas: 'clue', darts501: 'number' };
const looks = async (db: Db): Promise<Record<string, Looked>> => ((await setting(db, LOOKS)) as Record<string, Looked> | undefined) ?? {};
const noteLook = (db: Db, game: string, look: Looked) => db`
  INSERT INTO harness.policies AS p (key, value, note) VALUES (${LOOKS}, ${db.json({ [game]: look } as never)}, 'Written by HQ itself: when stored days were last held against the facts')
  ON CONFLICT (key) DO UPDATE SET updated_at = now(), value = p.value || jsonb_build_object(${game}::text, coalesce(p.value -> ${game}::text, '{}') || (excluded.value -> ${game}::text))`;

/** What a stored day says, texts and all: a version can stay the same when only words were corrected. */
async function hashOf(db: Db, game: string, day: string): Promise<string | undefined> {
  const { table, column, apart } = checkOf(game)!;
  return (await db.unsafe<Array<{ hash: string }>>(`SELECT md5(${column}::text${apart ? ` || ${apart}::text` : ''}) AS hash FROM public.${table} WHERE day = $1::date`, [day]))[0]?.hash;
}

/** Holds the stored days of a game against today's facts and writes down what is wrong. Null: another server is at it. */
export async function look(game: string, now?: Date): Promise<{ days: number; wrong: number } | null> {
  const maker = checkOf(game);
  if (!maker?.wrongNow) throw new Error(`${game} has no such check`);
  // One transaction, under one lock: an older look can never be written over a newer one.
  return await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '30s', true), set_config('idle_in_transaction_session_timeout', '60s', true)`;
    const [lock] = await tx<Array<{ got: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('hurt.look')) AS got`;
    if (!lock?.got) { gaveWay(); return null; }
    const rows = await tx.unsafe<Array<{ day: string; version: string; content: object; apart: Record<string, object> | null }>>(`
      SELECT day::text AS day, content_version::text AS version, ${maker.column} AS content, ${maker.apart ? `jsonb_build_object('${maker.apart}', ${maker.apart})` : 'NULL::jsonb'} AS apart
        FROM public.${maker.table} WHERE day >= $1::date ORDER BY day LIMIT ${MOST_DAYS}`, [await firstDay(tx, now)]);
    const { wrong, factKeys, unseen, unread = 0 }: Held = rows.length ? await against(tx, game, rows, now) : { wrong: new Map(), unseen: 0 };
    const hurt = rows.flatMap((r) => (wrong.has(r.day) ? [{ day: r.day, version: r.version, fact: factOf(game, r.day, { wrong, factKeys, unseen }), what: wrong.get(r.day)!.slice(0, MOST_LINES).map((w) => w.slice(0, 300)) }] : []));
    await tx`
      INSERT INTO harness.hurt_days AS h (game, day, version, what, fact_key)
      SELECT ${game}, x.day, x.version, x.what, x.fact FROM jsonb_to_recordset(${tx.json(hurt as never)}::jsonb) AS x(day date, version bigint, what text[], fact text)
      ON CONFLICT (game, day, version) DO UPDATE SET what = excluded.what, fact_key = excluded.fact_key, state = CASE WHEN h.state = 'gone' THEN 'found' ELSE h.state END, changed_at = CASE WHEN h.state = 'gone' THEN now() ELSE h.changed_at END,
        -- A mistake that comes back is a new one: what was decided about the old one does not hold.
        asked_at = CASE WHEN h.state = 'gone' THEN NULL ELSE h.asked_at END, asked_by = CASE WHEN h.state = 'gone' THEN NULL ELSE h.asked_by END, batch_fact = CASE WHEN h.state = 'gone' THEN NULL ELSE h.batch_fact END`;
    // Only what nobody asked for is forgotten: one on its way is held against the facts again before anything changes.
    await tx`
      UPDATE harness.hurt_days SET state = 'gone', changed_at = now() WHERE game = ${game} AND state IN ('found', 'person') AND (${rows.length < MOST_DAYS} OR day <= ${rows.at(-1)?.day ?? null}::date)
         AND NOT (day::text || ' ' || version::text = ANY(${tx.array(hurt.map((h) => `${h.day} ${h.version}`))}::text[]))`;
    await noteLook(tx, game, { at: (now ?? new Date()).toISOString(), days: rows.length, unseen, unread, failed: '' });
    return { days: rows.length, wrong: hurt.length };
  }) as { days: number; wrong: number } | null;
}

/** `loaded`: the change was written with the day itself. `unasked`: as if HQ had never asked, so it may ask again once it is switched on. */
interface Change { state?: HurtState; note: string; plan?: Plan | null; hash?: string; tries?: number; loaded?: true; unasked?: true }
const notByItself = ({ why, waits }: Stop): Change => (waits ? { note: why } : { state: 'found', plan: null, tries: 0, note: why, unasked: true });
type Stored = Pick<Plan['days'][number], 'before' | 'after' | 'day'>;
/** One step for one day: made and handed to the judge, his answer taken in, put in its place. */
async function step(r: Hurt & { game: RemadeGame }, now?: Date): Promise<Change> {
  const person = (note: string): Change => ({ state: 'person', plan: null, note });
  const again = (note: string): Change => (r.tries + 1 >= TRIES ? person(`${note}, ${TRIES} times`) : { plan: null, tries: r.tries + 1, note: `${note}: it is made once more` });
  const own = ownGame(r.game);
  const wrongNow = async (row: Omit<Read, 'day'>) => (await against(sql, r.game, [{ day: r.day, ...row }], now)).wrong.has(r.day);
  const factsRead = (db: Db, d: Stored, held = false) => (own ? own.facts(db, d, held, now ?? new Date()) : factsOf(db, r.game as Parameters<typeof factsOf>[1], d, held));
  let read = '';
  /** The facts move on while the judge reads: the old day has to be wrong still, and the new one right. */
  const facts = async (d: Plan['days'][number]): Promise<Change | null> => {
    read = d.word ?? (await factsRead(sql, d));
    const fresh = await against(sql, r.game, [{ day: r.day, ...d.before }], now);
    if (r.batch && factOf(r.game, r.day, fresh) !== r.batch) return notByItself({ why: 'The approved fact changed' });
    return !fresh.wrong.has(r.day) ? { state: 'gone', plan: null, note: 'The facts do not say so any more' } : (await wrongNow({ ...d.after, version: String(d.after.contentVersion) })) ? again('The new one holds a mistake too') : null;
  };
  const batchStop = async (db: Db): Promise<Stop | null> => {
    if (r.by !== AUTO) return null;
    if (r.batch && (r.batch !== r.fact || await policy(db, SAME_FACT) !== true))
      return { why: 'The fact changed or the same-fact switch is off' };
    return whyNot(db, r.game, now);
  };
  const stopped = await batchStop(sql);
  if (stopped) return notByItself(stopped);
  if (r.day < await firstDay(sql, now)) return person('Too near by now: players have it, or get it soon');
  if (r.late) return person(`Not ready after two days. ${r.note}`.trim());
  const planned = r.plan === null;
  let { plan, hash } = r;
  if (!plan) {
    hash = (await hashOf(sql, r.game, r.day)) ?? null;
    const seen = await played(sql, r.game, r.day);
    if (seen) return person(`Left alone: ${seen}`);
    if (r.batch) {
      const maker = checkOf(r.game)!;
      const rows = await sql.unsafe<Read[]>(`SELECT day::text AS day, content_version::text AS version, ${maker.column} AS content,
        ${maker.apart ? `jsonb_build_object('${maker.apart}', ${maker.apart})` : 'NULL::jsonb'} AS apart
        FROM public.${maker.table} WHERE day=$1::date AND content_version=$2::bigint`, [r.day, r.version]);
      if (!rows.length || factOf(r.game, r.day, await against(sql, r.game, rows, now)) !== r.batch)
        return notByItself({ why: 'The approved fact changed' });
    }
    const mended = own && (await own.plan(sql, r.day, now ?? new Date()));
    if (mended && 'person' in mended) return person(mended.person);
    if (mended && 'waits' in mended) return { note: mended.waits };
    if (mended && 'gone' in mended) return { state: 'gone', note: 'The day is not stored any more' };
    const made = mended ? { plan: mended.plan, skipped: new Map<string, string>() } : await planDays(r.game, { from: r.day, to: r.day, again: true, near: true, ...(now && { now }) });
    const held = made.skipped.get(r.day);
    if (held) return person(`Left alone: ${held}`);
    const d = made.plan.days[0];
    if (!d) return made.plan.left.length ? again('No good day could be made') : { state: 'gone', note: 'The day is not stored any more' };
    if (d.before.version !== r.version) return { state: 'gone', note: 'The day was changed meanwhile' };
    const stop = await facts(d);
    if (stop) return stop;
    plan = made.plan;
  }
  const said = await judgeDays(plan, now, true);
  const d = plan.days[0]!;
  if (d.state === 'back') return again('The Day Judge sent the new one back');
  if (d.state !== 'good') return { plan, hash: hash!, note: said };
  const stop = planned ? null : await facts(d);
  if (stop) return stop;
  const mine = (tx: Db) => tx`game = ${r.game} AND day = ${r.day}::date AND version = ${r.version}::bigint AND state = 'asked' AND claim = ${r.claim}`;
  let off: Stop | null = null;
  const hooks: Hooks = {
    near: true,
    guard: async (tx) => {
      if ((await tx`SELECT 1 FROM harness.hurt_days WHERE ${mine(tx)} FOR UPDATE`).length === 0) return 'another server works on it';
      if ((await hashOf(tx, r.game, r.day)) !== hash) return 'changed since it was planned: plan it again';
      // Switched off meanwhile: the switch is held until this ends.
      if (r.day < firstOpenDay(now ?? new Date()) && (await policy(tx, TOMORROW)) !== true) return 'too near: tomorrow is not put right now';
      off = await batchStop(tx);
      if (off) return off.why;
      return (await factsRead(tx, d, true)) === read ? null : 'the facts moved on since it was planned: plan it again';
    },
    // With the day itself: whatever stops the server afterwards, HQ knows what to undo.
    done: async (tx) => {
      await tx`UPDATE harness.hurt_days SET state = 'done', note = 'Made again', plan = NULL, plan_id = ${plan.id}, hash = ${(await hashOf(tx, r.game, r.day))!}, claim = NULL, changed_at = now() WHERE ${mine(tx)}`;
    },
  };
  const [o] = await loadDays(plan, 1, now, hooks);
  if (o!.done) return { note: '', loaded: true };
  if (off) return notByItself(off);
  return o!.why.endsWith('plan it again') ? again(o!.why.split(':')[0]!) : person(o!.why);
}

/** The days somebody asked for, a few a round, the one that waited longest first. */
export async function work(now?: Date): Promise<number> {
  const [{ start }] = await sql<[{ start: string }]>`SELECT clock_timestamp()::text AS start`;
  let done = 0;
  for (; done < STEPS; done += 1) {
    // Taken one by one under a number of its own: a server that hangs and wakes up later finds that the day is no longer its.
    const [r] = await sql<Hurt[]>`
      WITH x AS MATERIALIZED (SELECT game, day, version FROM harness.hurt_days WHERE state = 'asked' AND (busy_until IS NULL OR busy_until < ${start}::text::timestamptz) ORDER BY busy_until NULLS FIRST, day LIMIT 1 FOR UPDATE SKIP LOCKED)
      UPDATE harness.hurt_days h SET busy_until = clock_timestamp() + interval '10 minutes', claim = gen_random_uuid() FROM x
       WHERE h.game = x.game AND h.day = x.day AND h.version = x.version
      RETURNING h.game, h.day::text AS day, h.version::text AS version, h.claim::text AS claim, h.asked_by AS by, h.batch_fact AS batch, h.fact_key AS fact, h.hash, h.tries, h.note, h.plan, h.asked_at < now() - make_interval(hours => ${GIVE_UP_HOURS}) AS late`;
    if (!r) break;
    let change: Change;
    try {
      change = canRemake(r.game) ? await step({ ...r, game: r.game }, now) : { state: 'person', note: 'Its days are given out by a person' };
    } catch (err) {
      logger.warn({ err, game: r.game, day: r.day }, 'A stored day could not be made again');
      change = { note: 'It stopped on an error and is tried again' };
    }
    if (change.loaded) continue;
    await sql`
      UPDATE harness.hurt_days SET state = ${change.state ?? 'asked'}, note = ${change.note.slice(0, 500)}, tries = ${change.tries ?? r.tries}, hash = ${change.hash ?? r.hash}, claim = NULL, busy_until = clock_timestamp(), changed_at = now(),
             asked_at = CASE WHEN ${change.unasked === true} THEN NULL ELSE asked_at END, asked_by = CASE WHEN ${change.unasked === true} THEN NULL ELSE asked_by END, batch_fact = CASE WHEN ${change.unasked === true} THEN NULL ELSE batch_fact END,
             plan = ${change.plan === undefined ? sql`plan` : change.plan === null ? null : sql.json(change.plan as never)}
       WHERE game = ${r.game} AND day = ${r.day}::date AND version = ${r.version}::bigint AND state = 'asked' AND claim = ${r.claim}`;
  }
  return done;
}

const failedLately = (then: string | undefined, at: Date): boolean => !!then && Date.parse(then) >= at.getTime() - RETRY_AFTER_HOURS * 3_600_000;

export interface HurtDay { game: string; day: string; version: string }
export const hurtDays = {
  async board(now?: Date): Promise<HurtBoard> {
    return withStatementTimeout(async (t) => {
      const tx = t as unknown as Db;
      const open = await firstDay(tx, now);
      type Row = { game: string; day: string; version: string; plan: string | null; what: string[]; state: HurtState; note: string; found_at: Date; all: number };
      const fields = tx`game, day::text AS day, version::text AS version, plan_id AS plan, what, state, note, found_at, count(*) OVER ()::int AS all`;
      const wrong = await tx<Row[]>`SELECT ${fields} FROM harness.hurt_days WHERE state IN ('found', 'asked', 'person') AND day >= ${open}::date ORDER BY hurt_days.day, game LIMIT ${MOST_SHOWN}`;
      // On their own, so that a long list of mistakes never hides an undo.
      const done = await tx<Row[]>`SELECT ${fields} FROM harness.hurt_days WHERE state = 'done' AND changed_at > now() - make_interval(days => ${DONE_SHOWN_DAYS}) ORDER BY hurt_days.day, game LIMIT ${MOST_SHOWN}`;
      const seen = await looks(tx);
      const label = (game: string) => checkOf(game)?.label ?? game;
      const many = await tooMany(tx, now);
      const auto = (await setting(tx, 'hurt.auto')) === true;
      const lacks = auto ? lacking(seen, now ?? new Date()) : null;
      const stops = auto ? await factStops(tx, now) : [];
      const on = auto ? (await storesOn(tx)).filter((g) => !stops.some((s) => s.game === g)) : [];
      return {
        auto,
        without: WITHOUT,
        soonDays: SOON_DAYS,
        aDay: AUTO_A_DAY,
        stopped: many && { days: many.days, most: many.most },
        tonight: lacks && { failed: lacks.failed.map(label), left: lacks.left.map(label) },
        games: GAMES.map((game) => ({ game, label: label(game), remake: canRemake(game), byItself: on.some((g) => g === game), lookedAt: seen[game]?.at ?? null, days: seen[game]?.days ?? 0, unseen: seen[game]?.unseen ?? 0, parts: PARTS[game] ?? 'puzzle', unread: seen[game]?.unread ?? 0, failed: !!seen[game]?.failed })),
        more: (wrong[0]?.all ?? 0) - wrong.length,
        days: [...wrong, ...done].map(({ found_at, all: _, ...r }) => ({
          ...r, label: label(r.game), foundAt: found_at.toISOString(),
          canRemake: canRemake(r.game) && (r.state === 'found' || r.state === 'person'), canUndo: r.state === 'done' && r.day >= open,
        })),
      };
    }, 5_000);
  },

  /** A person asks for the day to be made again. Permission check (hurt.auto) and enqueue run in one atomic SQL statement. */
  async ask({ game, day, version }: HurtDay, by: string, now?: Date): Promise<{ asked: boolean }> {
    if (!canRemake(game)) throw new ConflictError('Days of this game are not made again by HQ.');
    if (day < await firstDay(sql, now)) throw new ConflictError('Too near: players have this day, or get it soon.');
    const [res] = await sql<Array<{ allowed: boolean; updated: boolean }>>`
      WITH gate AS (
        SELECT value = 'true'::jsonb AS allowed FROM harness.policies WHERE key = 'hurt.auto' FOR SHARE
      ), updated AS (
        UPDATE harness.hurt_days
           SET state = 'asked', asked_at = now(), asked_by = ${by}, batch_fact = NULL, tries = 0, plan = NULL, hash = NULL, claim = NULL, note = '', busy_until = NULL, changed_at = now()
         WHERE EXISTS (SELECT 1 FROM gate WHERE gate.allowed)
           AND game = ${game} AND day = ${day}::date AND version = ${version}::bigint AND state IN ('found', 'person')
        RETURNING 1
      )
      SELECT coalesce((SELECT allowed FROM gate), false) AS allowed, EXISTS (SELECT 1 FROM updated) AS updated`;
    if (!res?.allowed) throw new ConflictError('Remakes are switched off (hurt.auto is off). Switch it on before asking to remake a day.');
    if (!res.updated) throw new ConflictError('This day changed meanwhile. Load the page again.');
    return { asked: true };
  },

  /** Puts the old day back, mistake and all, while nobody can have seen the new one. `plan`: the very remake the person saw. */
  async undo({ game, day, version, plan }: HurtDay & { plan: string }, by: string, now?: Date): Promise<{ undone: boolean }> {
    const same = (db: Db) => db`game = ${game} AND day = ${day}::date AND version = ${version}::bigint AND state = 'done' AND plan_id = ${plan}`;
    if (!canRemake(game) || (await sql`SELECT 1 FROM harness.hurt_days WHERE ${same(sql)}`).length === 0) throw new ConflictError('There is nothing to undo. Load the page again.');
    const back = (db: Db) => db`UPDATE harness.hurt_days SET state = 'found', plan_id = NULL, hash = NULL, note = ${`Put back as it was by ${by}`}, changed_at = now() WHERE ${same(db)}`;
    const [o] = await undoPlan(game, plan, true, now, {
      near: true,
      guard: async (tx) => {
        const [r] = await tx<Array<{ hash: string }>>`SELECT hash FROM harness.hurt_days WHERE ${same(tx)} FOR UPDATE`;
        if (day < firstOpenDay(now ?? new Date()) && (await policy(tx, TOMORROW)) !== true) return 'today and tomorrow stay as they are';
        return r && (await hashOf(tx, game, day)) === r.hash ? null : 'changed again since';
      },
      done: async (tx) => { await back(tx); },
    });
    if (o && !o.done) throw new ConflictError(`It stays as it is: ${o.why}.`);
    if (o) return { undone: true };
    // Somebody undid it by hand (scripts/remake-days.ts). Whatever was stored since, this button cannot take back.
    const isOld = await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      const old = await isBack(tx, game, plan, day);
      if (old) await back(tx);
      else await tx`UPDATE harness.hurt_days SET state = 'gone', plan_id = NULL, hash = NULL, note = 'Undone by hand, and changed again since', changed_at = now() WHERE ${same(tx)}`;
      return old;
    });
    if (!isOld) throw new ConflictError('It was undone by hand and changed again since: nothing was put back.');
    return { undone: true };
  },

  async runDue(now?: Date): Promise<void> {
    // OFF parity (train-5a): with hurt.auto OFF, run neither queued remakes nor nightly scans.
    if ((await setting(sql, 'hurt.auto')) !== true) return;
    await work(now);
    const at = now ?? new Date();
    const hour = (at.getUTCHours() + 4) % 24;
    if (hour < HOURS.from || hour >= HOURS.to) return;
    const seen = await looks(sql);
    const game = GAMES.find((g) => !inNight(seen[g]?.at, at) && !failedLately(seen[g]?.failed, at));
    if (game) {
      try {
        const found = await look(game, now);
        if (!found) return;
        logger.info({ game, ...found }, 'Stored days held against the facts of today');
      } catch (err) {
        await noteLook(sql, game, { failed: at.toISOString(), broke: at.toISOString() });
        throw err;
      }
    }
    if ((await setting(sql, 'hurt.auto')) !== true) return;
    await countriesTonight(at, now);
    await askByItself(now);
  },
};

/**
 * After every game was looked at, and before HQ asks for anything: first all countries' days are looked at, then what is wrong with them counts beside
 * the world's (tooMany), and only then one is taken out or made anew. No game waits for a look that failed.
 */
async function countriesTonight(at: Date, now?: Date): Promise<void> {
  const seen = await looks(sql);
  if (lacking(seen, at)) return;
  const failed = async (g: HeldGame, err: unknown, what: string) => {
    // It is looked at again later this night.
    await noteLook(sql, lookOf(g), { at: '', failed: at.toISOString() });
    logger.warn({ err, game: g.label }, `Days of the countries could not be ${what}`);
  };
  const found: Array<{ g: HeldGame; of: FoundDays }> = [];
  for (const g of COUNTRIES) {
    const last = seen[lookOf(g)];
    if (inNight(last?.at, at) || failedLately(last?.failed, at)) continue;
    try {
      const of = await lookAtCountryDays(g, now);
      if (of) found.push({ g, of });
    } catch (err) {
      await failed(g, err, 'held against the facts');
    }
  }
  if (found.length === 0) return;
  let many: TooMany | null;
  try {
    many = await tooMany(sql, now ?? at, new Map(found.map(({ g, of }) => [lookOf(g), of.wrong.length])));
  } catch (err) {
    // Without the count nothing may be corrected, so none of these looks is done.
    for (const { g } of found) await failed(g, err, 'counted beside the world\'s');
    return;
  }
  for (const { g, of } of found) {
    await noteLook(sql, lookOf(g), { at: at.toISOString(), days: of.days, wrong: of.wrong.length, failed: '' });
    logger.info({ game: g.label, days: of.days, wrong: of.wrong.length }, 'Days of the countries held against the facts of today');
  }
  const wrong = found.filter(({ of }) => of.wrong.length > 0);
  if (wrong.length === 0) return;
  if (many) {
    await sql`INSERT INTO harness.events (type, level, message) VALUES ('day_build', 'warn', ${`The facts call ${many.days} stored days wrong at once, the world's and the countries' together, more than ${many.most}. None was changed: a person has to look at the facts first`})`;
    return;
  }
  for (const { g, of } of wrong) await correctCountryDays(g, of).catch((err: unknown) => failed(g, err, 'corrected'));
}

/** Games whose days HQ may change by itself while hurt.auto is on. */
async function storesOn(db: Db): Promise<RemadeGame[]> {
  const on = (await db<Array<{ key: string }>>`SELECT key FROM harness.policies WHERE key = ANY(${db.array(REMAKES.map(storeOf))}::text[]) AND value = 'true'::jsonb`).map((r) => r.key);
  return REMAKES.filter((g) => on.includes(storeOf(g)));
}

async function askByItself(now?: Date): Promise<void> {
  await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    // Two servers counting at once would both find room for three.
    await tx`SELECT pg_advisory_xact_lock(hashtext('hurt.auto'))`;
    const at = now ?? new Date();
    // Whether it is too much to be true is known only when every game was looked at.
    const seen = await looks(tx);
    if (lacking(seen, at) || (await tooMany(tx, now))) return;
    const same = (await policy(tx, SAME_FACT)) === true;
    const stops = await factStops(tx, now);
    for (const { why } of stops) await tx`INSERT INTO harness.events (type, level, message)
      SELECT 'day_build', 'warn', ${why} WHERE NOT EXISTS (SELECT 1 FROM harness.events WHERE type = 'day_build' AND message = ${why} AND created_at >= ${new Date(nightOf(at))})`;
    const games = (await storesOn(tx)).filter((g) => !stops.some((s) => s.game === g));
    const soon = addDays(georgiaDay(at), SOON_DAYS);
    // Of the later days: those HQ asked for in the last 24 hours, by how far they were then. All the days of one mistake take no other day's place.
    const [{ n }] = await tx<[{ n: number }]>`
      SELECT count(*)::int AS n FROM harness.hurt_days WHERE asked_by = ${AUTO} AND batch_fact IS NULL AND asked_at > ${at}::timestamptz - interval '24 hours' AND day > (asked_at AT TIME ZONE 'Asia/Tbilisi')::date + ${SOON_DAYS}::int`;
    // All the days of a game that HQ has to do with have one and the same mistake, and enough of its days were looked at to say that it is no flood.
    const batches = same ? await tx<Array<{ game: RemadeGame; key: string }>>`
      SELECT game, min(fact_key) AS key FROM harness.hurt_days
       WHERE game = ANY(${tx.array(games.filter((g) => WITH_FACTS.includes(g) && (seen[g]?.days ?? 0) >= SHARE_FROM))}::text[])
         AND ${undecided(tx, await firstDay(tx, at))} AND (state = 'found' OR asked_by = ${AUTO})
       GROUP BY game HAVING count(*) > ${AUTO_A_DAY} AND count(*) = count(fact_key) AND count(DISTINCT fact_key) = 1` : [];
    // A day a person put back, or that HQ gave up on, waits for a person. MATERIALIZED: as a part of the UPDATE the choice can be made more than once, and then the most is passed.
    const ask = (of: readonly RemadeGame[], which: ReturnType<typeof tx>, most: number | null, fact: string | null = null) => tx`
      WITH x AS MATERIALIZED (SELECT game, day, version FROM harness.hurt_days
               WHERE state = 'found' AND asked_at IS NULL AND game = ANY(${tx.array([...of])}::text[]) AND ${which} ORDER BY day, game LIMIT ${most} FOR UPDATE SKIP LOCKED)
      UPDATE harness.hurt_days h SET state = 'asked', asked_at = ${at}, asked_by = ${AUTO}, batch_fact = ${fact}, changed_at = now() FROM x
       WHERE h.game = x.game AND h.day = x.day AND h.version = x.version`;
    await ask(games, tx`day BETWEEN ${await firstDay(tx, at)}::date AND ${soon}::date`, null);
    for (const b of batches) await ask([b.game], tx`day > ${soon}::date AND fact_key = ${b.key}`, null, b.key);
    await ask(games.filter((g) => !batches.some((b) => b.game === g)), tx`day > ${soon}::date`, Math.max(0, AUTO_A_DAY - n));
  });
}
