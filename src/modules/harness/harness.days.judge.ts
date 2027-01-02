import { sql } from '../../db/index.js';
import { addDays } from '../buscaminas/buscaminas.days.js';
import { rulesFor } from './harness.days.new.js';
import type { DayMaker, JudgedItem, KeptDay, MadeDay } from './harness.days.facts.js';
import type { Spare } from './harness.days.spare.js';

// The Day Judge: an AI editor reads every day a script made before it is stored (agent `day-judge`, job `day_judge`;
// quizball-agents, src/harness/day-judge.ts). The scripts make sure a day is true; the judge says whether a fan would
// enjoy it. A day with a weak puzzle, or with one that looks untrue, is not stored: those puzzles are replaced, the
// others stay as they are, and the judge reads only the new ones.
//
//   round 1   the missing days are made and written down in harness.day_readings, and the judge gets them to read
//   round 2   its answer is in: good days are stored, the others are made again in the next round

type Db = typeof sql;

/** `said`: the judge's word on a puzzle that stayed from an earlier reading. */
type ReadItem = JudgedItem & { said?: Said };
/** `at`: when it was said, so a word carried from day to day ages. */
export type Said = Verdict & { at?: string };
export interface Reading { id: string; number: number; made: Array<{ day: string; row: MadeDay; items: ReadItem[] }>; answer: Verdict[] | null; seen: string; old: boolean }
/** `right`: of 100 fans, how many would get it right. `doubt`: what looks untrue, or empty. `words`: what has to leave a Codenames board. */
export interface Verdict { id: string; verdict: 'good' | 'ok' | 'weak'; reasons: string[]; right: number | null; doubt: string; why: string; words?: string[] }
interface Fault { day: string; key: string; text: string; reasons: string[]; doubt: string; why: string }

export const AGENT = 'day-judge';
/** After this long a reading is given up, answered or not, and the days are made again: the facts and the scripts move on. */
const GIVE_UP_HOURS = 24;
/** Readings of one game in 24 hours, and the wait after one that came to nothing: a judge who likes nothing must not cost more every round. */
export const READINGS_A_DAY = 8;
/** Readings of stored days that today's facts call wrong: one day each, so they are counted apart and take nothing from the days that are missing. */
const MISTAKES_A_DAY = 24;
/** How the `seen` of such a reading begins. */
export const MISTAKE = 'mistake:';
const REST_HOURS = 3;
const SWITCHED_OFF = 'HQ stopped storing this game';
/**
 * Made this many times, and players are this near to it: a good day that waits further away comes in its place (harness.days.spare.ts).
 * With none to spare it may keep one weak puzzle rather than stay empty; one that looks untrue never passes.
 */
const PATIENCE = 4;
const NEAR_DAYS = 3;
/** A day further away that was sent back that often is made again once a day: it must not use up the readings of the others. */
const TIRED_HOURS = 20;
/** What was found weak does not come back for this long. */
const REMEMBER_DAYS = 180;
/** What looked untrue rests only this long: the judge can be wrong, and the facts are read anew every night. */
const DOUBT_DAYS = 14;
/** The good puzzles of a day that was sent back stay in it this long; after that the facts they rest on are read anew. */
const KEEP_DAYS = 3;

/** Said of a puzzle the judge left out: nothing is wrong with it. */
const NOT_READ = 'not read';

export const itemId = (day: string, i: number): string => `${day}:${i}`;

/** What the judge said of the puzzles of one stored day, by the place of each in the day; empty when nobody has read it. */
export async function judgedDay(game: string, day: string, table: string): Promise<Map<number, Verdict>> {
  // The table's name comes from the fixed list of games. A day corrected since is no longer the one that was read.
  const [now] = await sql.unsafe<Array<{ version: string }>>(`SELECT content_version::text AS version FROM public.${table} WHERE day = $1::date`, [day]);
  const [row] = await sql<Array<{ items: ReadItem[] }>>`
    SELECT m->'items' AS items FROM (SELECT made FROM harness.day_readings WHERE game = ${game} AND status = 'done' AND result->'stored' ? ${day} ORDER BY created_at DESC LIMIT 1) r
     CROSS JOIN LATERAL jsonb_array_elements(r.made) AS m WHERE m->>'day' = ${day} AND m->>'version' = ${now?.version ?? ''}`;
  return new Map((row?.items ?? []).flatMap((item, i) => (item.said ? [[i, item.said] as const] : [])));
}
/** How many days of a game the judge is reading now. */
export async function daysBeingRead(game: string): Promise<number> {
  const [row] = await sql<Array<{ n: number }>>`SELECT jsonb_array_length(made) AS n FROM harness.day_readings WHERE game = ${game} AND status = 'reading'`;
  return row?.n ?? 0;
}
/** Pure: the judge's word on one puzzle, for people. */
export const judgeSays = (v: Pick<Verdict, 'verdict' | 'right' | 'why'>): string =>
  `Day Judge: ${v.verdict}${v.right === null ? '' : `, about ${v.right} of 100 would get it right`}.${v.why ? ` ${v.why}` : ''}`;

/** The stored days of a game that hold a weak puzzle because they would have stayed empty. A day corrected since is not among them. Pass `days` to limit the lookup to the dates shown. */
export async function daysWithWeak(game: string, table: string, days?: readonly string[], db: Db = sql): Promise<Set<string>> {
  if (days && days.length === 0) return new Set();
  const rows = days
    ? await db.unsafe<Array<{ day: string }>>(`
        SELECT DISTINCT d.day::text AS day
          FROM harness.day_readings r
          CROSS JOIN LATERAL jsonb_array_elements(r.result->'kept') AS k
          CROSS JOIN LATERAL jsonb_array_elements(r.made) AS m
          JOIN public.${table} d ON d.day::text = k->>'day' AND d.content_version::text = m->>'version'
         WHERE r.game = $1
           AND r.status = 'done'
           AND r.result ? 'kept'
           AND jsonb_array_length(r.result->'kept') > 0
           AND r.result->'stored' ?| $2::text[]
           AND d.day = ANY($2::date[])
           AND m->>'day' = k->>'day'`, [game, [...days]])
    : await db.unsafe<Array<{ day: string }>>(`
        SELECT DISTINCT d.day::text AS day
          FROM harness.day_readings r
          CROSS JOIN LATERAL jsonb_array_elements(r.result->'kept') AS k
          CROSS JOIN LATERAL jsonb_array_elements(r.made) AS m
          JOIN public.${table} d ON d.day::text = k->>'day' AND d.content_version::text = m->>'version'
         WHERE r.game = $1
           AND r.status = 'done'
           AND r.result ? 'kept'
           AND jsonb_array_length(r.result->'kept') > 0
           AND m->>'day' = k->>'day'`, [game]);
  return new Set(rows.map((r) => r.day));
}

/** Pure: a reading with the judge's answer written beside each puzzle. */
export function withAnswer(made: Reading['made'], answer: readonly Verdict[], at: string = new Date().toISOString()): Reading['made'] {
  const by = new Map(answer.map((a) => [a.id, { ...a, at }]));
  return made.map((m) => ({ ...m, items: m.items.map((item, i) => { const said = item.said ?? by.get(itemId(m.day, i)); return said ? { ...item, said } : item; }) }));
}
/** Nothing is wrong with the puzzle, so it stays when its day is made again. */
const stays = (v: Verdict | undefined): boolean => !!v && v.verdict !== 'weak' && !v.doubt;

const isNear = (day: string, today: string): boolean => day <= addDays(today, NEAR_DAYS);

/** Pure: which days may be stored, and what was wrong with the others. `tries`: how often each day was turned down before. `today`: null when the days are not empty, so none has to take a weak puzzle. */
export function decideDays(made: Reading['made'], tries: Tries, today: string | null): { store: Reading['made']; let: Fault[]; again: Fault[] } {
  const out: ReturnType<typeof decideDays> = { store: [], let: [], again: [] };
  for (const m of made) {
    const faults = m.items.flatMap((item): Fault[] => {
      const v = item.said;
      if (!v) return [{ day: m.day, key: item.key, text: item.text, reasons: [], doubt: NOT_READ, why: '' }];
      return stays(v) ? [] : [{ day: m.day, key: item.key, text: item.text, reasons: v.verdict === 'weak' ? v.reasons : [], doubt: v.doubt, why: v.why }];
    });
    const lets = today !== null && isNear(m.day, today) && faults.length === 1 && !faults[0]!.doubt && (tries.get(m.day)?.n ?? 0) + 1 >= PATIENCE;
    if (faults.length === 0 || lets) { out.store.push(m); out.let.push(...faults); } else out.again.push(...faults);
  }
  return out;
}

async function openReading(tx: Db, game: string): Promise<Reading | null> {
  const [row] = await tx<Reading[]>`
    SELECT id, number, made, answer, seen, created_at < now() - make_interval(hours => ${GIVE_UP_HOURS}) AS old FROM harness.day_readings WHERE game = ${game} AND status = 'reading' FOR UPDATE`;
  return row ?? null;
}

/** Pure: whether a puzzle's text is the one HQ showed under this title: all its words are there. */
export function isAbout(title: string, text: string): boolean {
  const words = title.replace(/ \((easy|medium|hard)\)$/, '').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2 && w !== 'and');
  return words.every((w) => text.includes(w));
}

/** What was turned down lately: by the judge, and by the team (Bad on a stored day in HQ), which counts for as long as the mark stands. */
export async function turnedDown(tx: Db, game: string, maker: DayMaker): Promise<Set<string>> {
  const rows = await tx<Array<{ key: string; doubt: string; reasons: string[]; fresh: boolean }>>`
    SELECT a->>'key' AS key, a->>'doubt' AS doubt, ARRAY(SELECT jsonb_array_elements_text(a->'reasons')) AS reasons, r.created_at > now() - make_interval(days => ${DOUBT_DAYS}) AS fresh
      FROM harness.day_readings r CROSS JOIN LATERAL jsonb_array_elements(r.result->'again') AS a
     WHERE r.game = ${game} AND r.status = 'done' AND r.created_at > now() - make_interval(days => ${REMEMBER_DAYS})`;
  // A fault of one dealing (its four mines) says nothing against the puzzle itself.
  const onlyDealt = (reasons: string[]) => reasons.length > 0 && reasons.every((x) => maker.dealt?.includes(x));
  const weak = (r: { reasons: string[] }) => r.reasons.length > 0 && !onlyDealt(r.reasons);
  const out = new Set(rows.filter((r) => (!r.doubt ? !onlyDealt(r.reasons) : r.doubt !== NOT_READ && (r.fresh || weak(r)))).map((r) => r.key));
  const marked = await tx<Array<{ id: string; title: string }>>`
    SELECT DISTINCT item_id AS id, title FROM harness.content_marks WHERE game = ${game} AND shelf = 'days' AND mark = 'bad' AND item_id ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}:[0-9]+$' ORDER BY 1 DESC LIMIT 500`;
  if (marked.length === 0) return out;
  const days = [...new Set(marked.map((m) => m.id.slice(0, 10)))];
  const stored = await tx.unsafe<Array<{ day: string; content: object; apart: Record<string, object> | null }>>(
    `SELECT day::text AS day, ${maker.column} AS content, ${maker.apart ? `jsonb_build_object('${maker.apart}', ${maker.apart})` : 'NULL::jsonb'} AS apart FROM public.${maker.table} WHERE day = ANY($1::date[])`, [days]);
  const items = await maker.items(tx, stored.map((s) => ({ day: s.day, content: s.content, ...(s.apart ? { apart: s.apart } : {}) })));
  const at = new Map(stored.map((s, i) => [s.day, items[i]!]));
  for (const { id, title } of marked) {
    const day = at.get(id.slice(0, 10));
    const item = day?.[day.length === 1 ? 0 : Number(id.slice(11))];
    // Another puzzle may stand there since: what the person read has to be this one.
    if (item && isAbout(title, item.text)) out.add(item.key);
  }
  return out;
}

/** The days sent back lately and what stays in each, with the judge's word on it by the puzzle's text: a changed one is read again. */
export type StayedDay = KeptDay & { said: ReadonlyMap<string, Said> };
async function stayed(tx: Db, game: string, days: readonly string[], avoid: ReadonlySet<string>): Promise<Map<string, StayedDay>> {
  const rows = await tx<Array<{ day: string; row: MadeDay; items: ReadItem[] }>>`
    SELECT DISTINCT ON (m->>'day') m->>'day' AS day, m->'row' AS row, m->'items' AS items
      FROM harness.day_readings r CROSS JOIN LATERAL jsonb_array_elements(r.made) AS m
     WHERE r.game = ${game} AND r.status = 'done' AND r.created_at > now() - make_interval(days => ${KEEP_DAYS}) AND m ? 'row' AND m->>'day' = ANY(${[...days]}::text[])
     ORDER BY m->>'day', r.created_at DESC`;
  return new Map(rows.flatMap((r) => {
    const since = new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString();
    const good = r.items.filter((i) => stays(i.said) && (i.said!.at ?? '9') > since && !avoid.has(i.key));
    return good.length ? [[r.day, { row: r.row, keys: new Set(good.map((i) => i.key)), said: new Map(good.map((i) => [i.text, i.said!])) }] as const] : [];
  }));
}

interface Result { stored: string[]; kept: Fault[]; again: Fault[]; changed?: true; /** The good day that came in the place of one of these, and from where. */ spares?: Spare[] }
/** `back`: the days that are made again and keep what was good. */
async function close(tx: Db, reading: Reading, status: 'done' | 'failed', result: Result | null, error: string | null, back: ReadonlySet<string> = new Set()): Promise<void> {
  await tx`UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = 'the reading was closed', lease_owner = NULL, lease_token = NULL, lease_until = NULL
            WHERE kind = 'day_judge' AND input->>'reading' = ${reading.id} AND status IN ('queued', 'running')`;
  // The day itself is kept only where it was sent back: a stored one is in the game's own table.
  await tx`UPDATE harness.day_readings SET status = ${status}, result = ${result ? tx.json(result as never) : null}, error = ${error?.slice(0, 500) ?? null}, finished_at = now(),
             made = ${tx.json(reading.made.map(({ day, row, items }) => (back.has(day) ? { day, row, items } : { day, version: String(row.contentVersion), items })) as never)} WHERE id = ${reading.id}`;
}

export const event = (tx: Db, level: 'info' | 'warn', message: string) => tx`INSERT INTO harness.events (type, level, message) VALUES ('day_judge', ${level}, ${message.slice(0, 1000)})`;
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

const roomsSeen = (maker: Pick<DayMaker, 'rooms'>): string => `(SELECT count(*) || ':' || max(updated_at) FROM public.${maker.rooms.table} WHERE game = $1${maker.rooms.table === 'duel_pool' ? ' AND day_part IS NULL' : ''})`;
/** What a new day must not repeat, as it is now: the stored days and what the rooms ask, but for rounds they took from past days. */
export async function seenNow(tx: Db, maker: Pick<DayMaker, 'table' | 'rooms' | 'countries'>): Promise<string> {
  const [row] = await tx.unsafe<Array<{ seen: string }>>(`
    SELECT md5(concat_ws('|', (SELECT string_agg(day || ':' || content_version, ',' ORDER BY day) FROM public.${maker.table}),
      ${roomsSeen(maker)}${maker.countries ? `,
      -- Nothing as long as no country has a day, so a reading from before there were any is still the same.
      (SELECT string_agg(market || day || ':' || content_version, ',' ORDER BY market, day) FROM public.daily_country_days WHERE game = '${maker.countries}')` : ''})) AS seen`, [maker.rooms.game]);
  return row!.seen;
}
/** Only what the rooms ask. */
export async function roomsNow(tx: Db, maker: Pick<DayMaker, 'rooms'>): Promise<string> {
  const [row] = await tx.unsafe<Array<{ seen: string | null }>>(`SELECT ${roomsSeen(maker)} AS seen`, [maker.rooms.game]);
  return row!.seen ?? '';
}

/** HQ stores this game no longer, or `why`: a day still with the judge must not appear when it does again, perhaps with a repaired script. */
export async function abandon(tx: Db, game: string, why: string = SWITCHED_OFF): Promise<void> {
  const open = await openReading(tx, game);
  if (open) await close(tx, open, 'failed', null, why);
  await tx`UPDATE harness.day_readings SET made = (SELECT jsonb_agg(m - 'row') FROM jsonb_array_elements(made) AS m)
            WHERE game = ${game} AND status = 'done' AND created_at > now() - make_interval(days => ${KEEP_DAYS}) AND jsonb_path_exists(made, '$[*].row')`;
}

/** The next step of a game whose days are read first: days that passed (`store`), or which to `make` (without the puzzles turned down, and with those that stay), or neither while the judge reads. */
export interface NextStep { store: MadeDay[]; make: { days: string[]; avoid: Set<string>; kept: Map<string, StayedDay>; seen: string } | null }

/** HQ's word about a stored day that came nearer. */
export const sayBrought = (tx: Db, maker: Pick<DayMaker, 'label'>, x: Spare, why = `nothing was ready for ${x.day}`) => event(tx, x.repeats ? 'warn' : 'info',
  `${maker.label}: ${why}, so the good day of ${x.from} comes in its place${x.repeats ? '. It shows again what a day near it shows, because no other fits better and the day would be empty' : ''}. A new one is made for ${x.from}`);

/** How a maker stores what the judge let through. With spare days: `spare` and `storeFirst`. Without (the days of a country: a missing one is the world's): `put`, which stores the days that passed and says which it stored, for it can still refuse one; the reading notes no day that is not there. */
export type Storing = { spare?: (days: readonly string[], empty: boolean) => Promise<Spare[]>; storeFirst?: (rows: readonly MadeDay[]) => Promise<void>; put?: undefined } | { put: (rows: MadeDay[]) => Promise<string[]>; spare?: undefined; storeFirst?: undefined };

/** Closes the reading that has its answer, or that never got one. Runs under the game's own lock. */
export async function nextStep(tx: Db, game: string, maker: DayMaker, missing: readonly string[], today: string, { spare = async () => [], storeFirst = async () => undefined, put }: Storing = {}): Promise<NextStep> {
  const open = await openReading(tx, game);
  if (!open) {
    const [lately] = await tx<Array<{ n: number; rests: boolean }>>`
      SELECT (count(*) FILTER (WHERE created_at > now() - interval '24 hours' AND NOT starts_with(seen, ${MISTAKE})))::int AS n,
             coalesce(bool_or(status = 'failed' AND error IS DISTINCT FROM ${SWITCHED_OFF} AND finished_at > now() - make_interval(hours => ${REST_HOURS})), false) AS rests
        FROM harness.day_readings WHERE game = ${game} AND created_at > now() - interval '48 hours'`;
    if (lately!.rests || lately!.n >= READINGS_A_DAY) return { store: [], make: null };
    const avoid = await turnedDown(tx, game, maker);
    const tries = await triesOf(tx, game);
    const days = missing.filter((day) => { const t = tries.get(day); return !t || t.n < PATIENCE || !t.lately || isNear(day, today); });
    if (days.length === 0) return { store: [], make: null };
    return { store: [], make: { days, avoid, kept: await stayed(tx, game, missing, avoid), seen: await seenNow(tx, maker) } };
  }
  if (!open.answer || open.old) {
    const [dead] = await tx<Array<{ error: string | null }>>`SELECT error FROM harness.jobs WHERE kind = 'day_judge' AND input->>'reading' = ${open.id} AND status IN ('failed', 'cancelled') LIMIT 1`;
    if (!dead && !open.old) return { store: [], make: null };
    const why = dead ? dead.error ?? 'the judge gave up' : `${open.answer ? 'its answer waited' : 'no answer after'} ${GIVE_UP_HOURS} hours`;
    await close(tx, open, 'failed', null, why);
    // The error of a failed job can quote the puzzles, and everybody in HQ reads this log.
    await event(tx, 'warn', `${maker.label}: reading ${open.number} came to nothing (${dead ? 'see its job for the error' : why}). No day was stored; they are made again`);
    return { store: [], make: null };
  }
  // A day somebody loaded meanwhile is theirs, and yesterday is too late.
  open.made = withAnswer(open.made, open.answer);
  const wanted = open.made.filter((m) => missing.includes(m.day));
  const tries = await triesOf(tx, game);
  const said = decideDays(wanted, tries, today);
  // Somebody loaded a day or a room question meanwhile, so these could ask the same: they are put together again from what
  // was good, against what is there now.
  const changed = open.seen !== (await seenNow(tx, maker));
  const spoilt = changed ? new Set<string>() : (await maker.spoilt?.(tx, said.store.map((s) => s.row))) ?? new Set<string>();
  const good = { ...said, store: said.store.filter((s) => !spoilt.has(s.day)), let: said.let.filter((f) => !spoilt.has(f.day)) };
  let spares: Spare[] = [];
  // Near, and nothing good after so many tries, whatever is wrong with it.
  const tired = (m: { day: string }) => isNear(m.day, today) && (tries.get(m.day)?.n ?? 0) + 1 >= PATIENCE && [...said.let, ...said.again].some((f) => f.day === m.day);
  // Players stand before nothing today, then tomorrow: these come first. A day that could keep one weak puzzle is not empty.
  const empty = missing.filter((day) => day <= addDays(today, 1) && !good.store.some((x) => x.day === day)).sort();
  const lacking = changed || put ? [] : [...empty, ...wanted.filter((m) => tired(m) && !empty.includes(m.day)).map((m) => m.day).sort()];
  // What this reading stores stands already when a spare day looks at its new neighbours. That includes a weak one no spare day
  // comes for, which is known only once they were looked for: then they are chosen again, beside it.
  const first = new Set(lacking.length ? good.store.filter((x) => !lacking.includes(x.day)).map((x) => x.day) : []);
  const weak = lacking.filter((day) => good.store.some((x) => x.day === day));
  for (let again = lacking.length > 0; again;) {
    if (weak.length) await tx.unsafe('SAVEPOINT weak_days');
    if (first.size) await storeFirst(good.store.filter((x) => first.has(x.day)).map((x) => x.row));
    spares = await spare(empty, true);
    for (const day of lacking) if (!empty.includes(day) && !first.has(day)) spares.push(...await spare([day], false));
    const stay = weak.filter((day) => !first.has(day) && !spares.some((x) => x.day === day));
    again = stay.length > 0 && spares.length > 0;
    if (!again) break;
    await tx.unsafe('ROLLBACK TO SAVEPOINT weak_days');
    for (const day of stay) first.add(day);
  }
  const came = new Set(spares.map((x) => x.day));
  const alone = changed || put ? [] : wanted.filter((m) => tired(m) && !came.has(m.day) && said.again.some((f) => f.day === m.day));
  const { store: passed, let: let_, again } = changed ? { store: [], let: [], again: [...said.again, ...said.let] }
    : { store: good.store.filter((x) => !came.has(x.day)), let: good.let.filter((f) => !came.has(f.day)), again: [...good.again, ...good.let.filter((f) => came.has(f.day))] };
  const result = { stored: passed.map((s) => s.day), kept: let_, again, ...(changed && { changed }), ...(spares.length && { spares }) };
  await close(tx, open, 'done', result, null, new Set(changed ? wanted.map((m) => m.day) : again.map((a) => a.day)));
  // After it is closed: whether a country has enough left is counted without what this very reading turned down.
  const there = new Set(put && passed.length ? await put(passed.map((s) => s.row)) : result.stored);
  const [store, kept, refused] = [passed.filter((s) => there.has(s.day)), let_.filter((f) => there.has(f.day)), passed.length - there.size];
  if (refused) await tx`UPDATE harness.day_readings SET result = ${tx.json({ ...result, stored: store.map((s) => s.day), kept } as never)} WHERE id = ${open.id}`;
  const back = new Set(again.map((a) => a.day)).size;
  if (spoilt.size) await event(tx, 'info', `${maker.label}: what ${count(spoilt.size, 'day')} held was corrected or taken out while the Day Judge was reading, so ${spoilt.size === 1 ? 'it is' : 'they are'} made again`);
  if (refused) await event(tx, 'info', `${maker.label}: ${count(refused, 'day')} the Day Judge let through could not be stored any more`);
  if (changed && wanted.length) await event(tx, 'info', `${maker.label}: days or room questions were added while the Day Judge was reading, so ${count(wanted.length, 'day')} ${wanted.length === 1 ? 'is' : 'are'} put together again`);
  else if (back) await event(tx, 'info', `${maker.label}: the Day Judge read ${count(wanted.length, 'day')} and sent ${back} back (${count(again.filter((a) => !a.doubt).length, 'weak puzzle')}, ${again.filter((a) => a.doubt).length} that looked untrue)`);
  for (const x of spares) await sayBrought(tx, maker, x, wanted.some((m) => m.day === x.day && tired(m)) ? `${x.day} was sent back ${PATIENCE} times or more` : undefined);
  for (const m of alone) await event(tx, 'warn', `${maker.label}: ${m.day} was sent back ${PATIENCE} times or more, nothing of it may be stored, and no spare day is left. It is made again`);
  for (const f of kept) await event(tx, 'warn', `${maker.label}: ${f.day} is stored with one weak puzzle, because it was sent back ${PATIENCE - 1} times or more, no spare day could take its place, and it would have been empty. HQ shows it at the day`);
  return { store: store.filter((s) => !first.has(s.day)).map((s) => s.row), make: null };
}

/** How often each day was sent back in the last weeks, and whether that happened just now. */
export type Tries = ReadonlyMap<string, { n: number; lately: boolean }>;
const triesOf = async (tx: Db, game: string): Promise<Tries> => new Map((await tx<Array<{ day: string; n: number; lately: boolean }>>`
  SELECT a->>'day' AS day, count(DISTINCT r.id)::int AS n, bool_or(r.finished_at > now() - make_interval(hours => ${TIRED_HOURS})) AS lately FROM harness.day_readings r CROSS JOIN LATERAL jsonb_array_elements(r.result->'again') AS a
   WHERE r.game = ${game} AND r.status = 'done' AND r.created_at > now() - interval '45 days' GROUP BY 1`).map(({ day, n, lately }) => [day, { n, lately }]));

/** What days that are made again though they are stored may not hold, and what stays of those sent back (harness.days.remake.ts). */
export async function toMake(tx: Db, game: string, maker: DayMaker, days: readonly string[]): Promise<{ avoid: Set<string>; kept: Map<string, StayedDay> }> {
  const avoid = await turnedDown(tx, game, maker);
  return { avoid, kept: await stayed(tx, game, days, avoid) };
}

/** Whether the judge has room for a reading of stored days: none open, and some left today for the days that are missing. */
export async function hasRoom(tx: Db, game: string, mistake = false): Promise<boolean> {
  const [row] = await tx<Array<{ open: boolean; n: number }>>`
    SELECT coalesce(bool_or(status = 'reading'), false) AS open,
           (count(*) FILTER (WHERE created_at > now() - interval '24 hours' AND starts_with(seen, ${MISTAKE}) = ${mistake}))::int AS n FROM harness.day_readings WHERE game = ${game}`;
  return !row!.open && row!.n < (mistake ? MISTAKES_A_DAY : READINGS_A_DAY - 2);
}
export const openReadingId = async (tx: Db, game: string): Promise<string | null> => (await openReading(tx, game))?.id ?? null;

/**
 * The judge's answer on days that are stored already and made again: which may take their place and which not. The game's own
 * round may have closed the reading before, because none of its days was missing. Runs under the game's own lock.
 */
export async function answerOn(tx: Db, game: string, id: string, days: Reading['made']): Promise<'waits' | 'failed' | { good: string[]; again: string[] }> {
  const [row] = await tx<Array<Reading & { status: string; result: Result | null; dead: boolean }>>`
    SELECT id, number, made, answer, seen, false AS old, status, result,
           EXISTS (SELECT 1 FROM harness.jobs j WHERE j.kind = 'day_judge' AND j.input->>'reading' = r.id::text AND j.status IN ('failed', 'cancelled')) AS dead
      FROM harness.day_readings r WHERE id = ${id} AND game = ${game} FOR UPDATE`;
  if (!row || row.status === 'failed') return 'failed';
  if (!row.answer) {
    if (row.status === 'reading' && !row.dead) return 'waits';
    if (row.status === 'reading') await close(tx, row, 'failed', null, 'the judge gave up');
    return 'failed';
  }
  if (row.result && (row.result.stored.length || row.result.again.length)) return { good: row.result.stored, again: [...new Set(row.result.again.map((a) => a.day))] };
  const made = withAnswer(days, row.answer);
  const { store, let: kept, again } = decideDays(made, await triesOf(tx, game), null);
  const back = new Set(again.map((a) => a.day));
  await close(tx, { ...row, made }, 'done', { stored: store.map((s) => s.day), kept, again }, null, back);
  return { good: store.map((s) => s.day), again: [...back] };
}

/** Another reader than the Day Judge, with what his job has to know besides, how often it may be tried, and its turn among the jobs (a higher number is later). */
export interface AskedOf { agent?: string; tries?: number; priority?: number; input?: Record<string, unknown> }
/** Hands newly made days to the judge; those that hold nothing he has not read are returned, to be stored. Nothing when another server was first. Runs under the game's own lock. */
export async function handToJudge(tx: Db, game: string, today: string, rows: readonly MadeDay[], items: ReadonlyArray<readonly JudgedItem[]>, { kept, seen }: Pick<NonNullable<NextStep['make']>, 'kept' | 'seen'>, by: AskedOf = {}): Promise<MadeDay[]> {
  if (await openReading(tx, game)) return [];
  const made = rows.map((row, i) => ({ day: row.day, row, items: items[i]!.map((item, at): ReadItem => {
    const said = kept.get(row.day)?.said.get(item.text);
    return said ? { ...item, said: { ...said, id: itemId(row.day, at) } } : item;
  }) }));
  if (made.every((m) => m.items.every((i) => i.said))) {
    await tx`INSERT INTO harness.day_readings (game, status, made, seen, result, finished_at) VALUES (${game}, 'done',
      ${tx.json(made.map(({ day, row, items: read }) => ({ day, version: String(row.contentVersion), items: read })) as never)}, ${seen}, ${tx.json({ stored: made.map((m) => m.day), kept: [], again: [] } as never)}, now())`;
    return [...rows];
  }
  const [reading] = await tx<Array<{ id: string }>>`INSERT INTO harness.day_readings (game, made, seen) VALUES (${game}, ${tx.json(made as never)}, ${seen}) RETURNING id`;
  await tx`INSERT INTO harness.jobs (kind, agent_slug, priority, max_attempts, input) VALUES ('day_judge', ${by.agent ?? AGENT}, ${by.priority ?? 4}, ${by.tries ?? 3}, ${tx.json({
    reading: reading!.id, game, today, items: made.flatMap((m) => m.items.flatMap((item, i) => (item.said ? [] : [{ id: itemId(m.day, i), text: item.text }]))), ...rulesFor(game), ...by.input,
  } as never)})`;
  return [];
}
