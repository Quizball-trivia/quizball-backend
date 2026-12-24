import { sql } from '../../db/index.js';
import type { DayMaker, JudgedItem, MadeDay } from './harness.days.facts.js';

// The Day Judge: an AI editor reads every day a script made before it is stored (agent `day-judge`, job `day_judge`;
// quizball-agents, src/harness/day-judge.ts). The scripts make sure a day is true; the judge says whether a fan would
// enjoy it. A day with a weak puzzle, or with one that looks untrue, is not stored: it is made again without it.
//
//   round 1   the missing days are made and written down in harness.day_readings, and the judge gets them to read
//   round 2   its answer is in: good days are stored, the others are made again in the next round

type Db = typeof sql;

export interface Reading { id: string; number: number; made: Array<{ day: string; row: MadeDay; items: JudgedItem[] }>; answer: Verdict[] | null; old: boolean }
/** `right`: of 100 fans, how many would get it right. `doubt`: what looks untrue, or empty. */
export interface Verdict { id: string; verdict: 'good' | 'ok' | 'weak'; reasons: string[]; right: number | null; doubt: string; why: string }
interface Fault { day: string; key: string; text: string; reasons: string[]; doubt: string; why: string }

const AGENT = 'day-judge';
/** No answer after this long: the reading is given up and the days are made again. */
const GIVE_UP_HOURS = 24;
/** Made this many times, a day may keep one weak puzzle rather than stay empty. One that looks untrue never passes. */
const PATIENCE = 4;
/** What was found weak does not come back for this long. */
const REMEMBER_DAYS = 180;

/** Said of a puzzle the judge left out: nothing is wrong with it. */
const NOT_READ = 'not read';

export const itemId = (day: string, i: number): string => `${day}:${i}`;

/** What the judge said of the puzzles of one stored day, by the place of each in the day; empty when nobody has read it. */
export async function judgedDay(game: string, day: string): Promise<Map<number, Verdict>> {
  const rows = await sql<Array<{ v: Verdict }>>`
    SELECT v FROM (SELECT answer FROM harness.day_readings WHERE game = ${game} AND status = 'done' AND result->'stored' ? ${day} ORDER BY created_at DESC LIMIT 1) r
     CROSS JOIN LATERAL jsonb_array_elements(r.answer) AS v WHERE v->>'id' LIKE ${`${day}:%`}`;
  return new Map(rows.map(({ v }) => [Number(v.id.slice(11)), v]));
}
/** How many days of a game the judge is reading now. */
export async function daysBeingRead(game: string): Promise<number> {
  const [row] = await sql<Array<{ n: number }>>`SELECT jsonb_array_length(made) AS n FROM harness.day_readings WHERE game = ${game} AND status = 'reading'`;
  return row?.n ?? 0;
}
/** Pure: the judge's word on one puzzle, for people. */
export const judgeSays = (v: Pick<Verdict, 'verdict' | 'right' | 'why'>): string =>
  `Day Judge: ${v.verdict}${v.right === null ? '' : `, about ${v.right} of 100 would get it right`}.${v.why ? ` ${v.why}` : ''}`;

/** Pure: which days may be stored, and what was wrong with the others. `tries`: how often each day was turned down before. */
export function decideDays(made: Reading['made'], answer: readonly Verdict[], tries: ReadonlyMap<string, number>): { store: Reading['made']; let: Fault[]; again: Fault[] } {
  const said = new Map(answer.map((a) => [a.id, a]));
  const out: ReturnType<typeof decideDays> = { store: [], let: [], again: [] };
  for (const m of made) {
    const faults = m.items.flatMap((item, i): Fault[] => {
      const v = said.get(itemId(m.day, i));
      if (!v) return [{ day: m.day, key: item.key, text: item.text, reasons: [], doubt: NOT_READ, why: '' }];
      return v.verdict === 'weak' || v.doubt ? [{ day: m.day, key: item.key, text: item.text, reasons: v.verdict === 'weak' ? v.reasons : [], doubt: v.doubt, why: v.why }] : [];
    });
    const lets = faults.length === 1 && !faults[0]!.doubt && (tries.get(m.day) ?? 0) + 1 >= PATIENCE;
    if (faults.length === 0 || lets) { out.store.push(m); out.let.push(...faults); } else out.again.push(...faults);
  }
  return out;
}

async function openReading(tx: Db, game: string): Promise<Reading | null> {
  const [row] = await tx<Reading[]>`
    SELECT id, number, made, answer, created_at < now() - make_interval(hours => ${GIVE_UP_HOURS}) AS old FROM harness.day_readings WHERE game = ${game} AND status = 'reading' FOR UPDATE`;
  return row ?? null;
}

/** What was turned down lately: by the judge, and by the team (Bad on a stored day in HQ). */
async function turnedDown(tx: Db, game: string, maker: DayMaker): Promise<Set<string>> {
  const rows = await tx<Array<{ key: string; doubt: string; reasons: string[] }>>`
    SELECT a->>'key' AS key, a->>'doubt' AS doubt, ARRAY(SELECT jsonb_array_elements_text(a->'reasons')) AS reasons
      FROM harness.day_readings r CROSS JOIN LATERAL jsonb_array_elements(r.result->'again') AS a
     WHERE r.game = ${game} AND r.status = 'done' AND r.created_at > now() - make_interval(days => ${REMEMBER_DAYS})`;
  // A fault of one dealing (its four mines) says nothing against the puzzle itself.
  const onlyDealt = (reasons: string[]) => reasons.length > 0 && reasons.every((x) => maker.dealt?.includes(x));
  const out = new Set(rows.filter((r) => (r.doubt ? r.doubt !== NOT_READ : !onlyDealt(r.reasons))).map((r) => r.key));
  const marked = await tx<Array<{ id: string }>>`
    SELECT DISTINCT item_id AS id FROM harness.content_marks WHERE game = ${game} AND shelf = 'days' AND mark = 'bad' AND item_id ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}:[0-9]+$' LIMIT 500`;
  if (marked.length === 0) return out;
  const days = [...new Set(marked.map((m) => m.id.slice(0, 10)))];
  const stored = await tx.unsafe<Array<{ day: string; content: object; apart: Record<string, object> | null }>>(
    `SELECT day::text AS day, ${maker.column} AS content, ${maker.apart ? `jsonb_build_object('${maker.apart}', ${maker.apart})` : 'NULL::jsonb'} AS apart FROM public.${maker.table} WHERE day = ANY($1::date[])`, [days]);
  const items = await maker.items(tx, stored.map((s) => ({ day: s.day, content: s.content, ...(s.apart ? { apart: s.apart } : {}) })));
  const at = new Map(stored.map((s, i) => [s.day, items[i]!]));
  for (const { id } of marked) {
    const day = at.get(id.slice(0, 10));
    const item = day?.[day.length === 1 ? 0 : Number(id.slice(11))];
    if (item) out.add(item.key);
  }
  return out;
}

async function close(tx: Db, reading: Reading, status: 'done' | 'failed', result: object | null, error: string | null): Promise<void> {
  await tx`UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = 'the reading was closed', lease_owner = NULL, lease_token = NULL, lease_until = NULL
            WHERE kind = 'day_judge' AND input->>'reading' = ${reading.id} AND status IN ('queued', 'running')`;
  // What would be stored is in the game's own table now, or was thrown away: only what was read is kept.
  await tx`UPDATE harness.day_readings SET status = ${status}, result = ${result ? tx.json(result as never) : null}, error = ${error?.slice(0, 500) ?? null}, finished_at = now(),
             made = ${tx.json(reading.made.map(({ day, items }) => ({ day, items })) as never)} WHERE id = ${reading.id}`;
}

const event = (tx: Db, level: 'info' | 'warn', message: string) => tx`INSERT INTO harness.events (type, level, message) VALUES ('day_judge', ${level}, ${message.slice(0, 1000)})`;
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The next step of a game whose days are read first: days that passed (`store`), or what to make (`avoid`: puzzles turned down), or neither while the judge reads. */
export interface NextStep { store: MadeDay[]; avoid: Set<string> | null }

/** Closes the reading that has its answer, or that never got one. Runs under the game's own lock. */
export async function nextStep(tx: Db, game: string, maker: DayMaker, missing: readonly string[]): Promise<NextStep> {
  const open = await openReading(tx, game);
  if (!open) return { store: [], avoid: await turnedDown(tx, game, maker) };
  if (!open.answer) {
    const [dead] = await tx<Array<{ error: string | null }>>`SELECT error FROM harness.jobs WHERE kind = 'day_judge' AND input->>'reading' = ${open.id} AND status IN ('failed', 'cancelled') LIMIT 1`;
    if (!dead && !open.old) return { store: [], avoid: null };
    const why = dead ? dead.error ?? 'the judge gave up' : `no answer after ${GIVE_UP_HOURS} hours`;
    await close(tx, open, 'failed', null, why);
    await event(tx, 'warn', `${maker.label}: reading ${open.number} came to nothing (${why}). No day was stored; they are made again`);
    return { store: [], avoid: null };
  }
  // A day somebody loaded meanwhile is theirs, and one that has begun is too late.
  const wanted = open.made.filter((m) => missing.includes(m.day));
  const before = new Map((await tx<Array<{ day: string; n: number }>>`
    SELECT a->>'day' AS day, count(DISTINCT r.id)::int AS n FROM harness.day_readings r CROSS JOIN LATERAL jsonb_array_elements(r.result->'again') AS a
     WHERE r.game = ${game} AND r.status = 'done' AND r.created_at > now() - interval '45 days' GROUP BY 1`).map((r) => [r.day, r.n]));
  const { store, let: kept, again } = decideDays(wanted, open.answer, before);
  await close(tx, open, 'done', { stored: store.map((s) => s.day), kept, again }, null);
  const back = new Set(again.map((a) => a.day)).size;
  if (back) await event(tx, 'info', `${maker.label}: the Day Judge read ${count(wanted.length, 'day')} and sent ${back} back (${count(again.filter((a) => !a.doubt).length, 'weak puzzle')}, ${again.filter((a) => a.doubt).length} that looked untrue)`);
  return { store: store.map((s) => s.row), avoid: null };
}

/** Hands newly made days to the judge. False when another server has done so meanwhile. Runs under the game's own lock. */
export async function handToJudge(tx: Db, game: string, today: string, rows: readonly MadeDay[], items: ReadonlyArray<readonly JudgedItem[]>): Promise<boolean> {
  if (await openReading(tx, game)) return false;
  const made = rows.map((row, i) => ({ day: row.day, row, items: items[i]! }));
  const [reading] = await tx<Array<{ id: string }>>`INSERT INTO harness.day_readings (game, made) VALUES (${game}, ${tx.json(made as never)}) RETURNING id`;
  await tx`INSERT INTO harness.jobs (kind, agent_slug, priority, input) VALUES ('day_judge', ${AGENT}, 4, ${tx.json({
    reading: reading!.id, game, today, items: made.flatMap((m) => m.items.map((item, i) => ({ id: itemId(m.day, i), text: item.text }))),
  } as never)})`;
  return true;
}
