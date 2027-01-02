import { sql } from '../../db/index.js';
import { releaseDay } from '../buscaminas/buscaminas.days.js';
import { AGENT, answerOn, event, handToJudge, type Reading, type Said, withAnswer } from './harness.days.judge.js';
import type { JudgedItem } from './harness.days.facts.js';
import { policy } from './harness.days.drawn.js';
import { independent } from './harness.days.readers.js';
import { TOP_TEN } from './harness.days.top10.js';
import { gaveWay } from './harness.rounds.js';

// The Day Judge reads days that were stored before he began: a few each night, the soonest first. He only looks. What he calls
// weak is read by an AI of another maker, who is not told; what both call weak is written down for a person. No day is changed.
//
// One row in harness.day_reads for each day, under the day it is played and the version that was read.

type Db = typeof sql;
interface Looked {
  game: string; label: string; table: string; column: string; policy: string;
  /** Days taken in a night. */
  nightly: number;
  items(tx: Db, rows: ReadonlyArray<{ day: string; content: object }>): Promise<JudgedItem[][]>;
}
type Round = { difficulty: string; answer: { display: { en: string } }; clues: Array<{ text: { en: string } }> };
/** Pure: each footballer of a stored Who Am I? day with his clues in the order the player opens them. */
export const ladders = (content: object): JudgedItem[] => (content as Round[]).map((r) => ({
  key: r.answer.display.en, text: `[${r.difficulty}] ${r.answer.display.en}: ${r.clues.map((c, i) => `(${i + 1}) ${c.text.en}`).join(' ')}`,
}));

export const LOOKED: readonly Looked[] = [
  { game: 'tenable', label: 'Top 10', table: 'tenable_days', column: 'list', policy: 'days.tenable.judge.stored', nightly: 4, items: (tx, rows) => TOP_TEN.items(tx, rows) },
  // A footballer's ladder of clues is one entry, so a day is ten of them.
  { game: 'pistas', label: 'Who Am I?', table: 'pistas_days', column: 'rounds', policy: 'days.pistas.judge.stored', nightly: 2, items: async (_tx, rows) => rows.map((r) => ladders(r.content)) },
];
export const rowOf = (game: string): string => `look/${game}`;
const laneOf = (game: string) => [{ key: `look:${game}`, agent: AGENT, state: 'reading' }, { key: `look:${game}/second`, agent: 'day-judge-second', state: 'second' }] as const;
/** Readings of one day that brought no word of it. After them it is left unread. */
const MOST_CALLS = 3;

type Word = Said & { model: string };
interface Item { key: string; text: string; first?: Word; second?: Word }
interface Row { day: string; state: string; parts: [{ night: string; calls: number; items: Item[] }] }
const bad = (v: Said) => v.verdict === 'weak' || !!v.doubt;

/** Once a night: the next days whose content nobody has read. */
async function discover(tx: Db, g: Looked, now: Date): Promise<void> {
  const local = new Date(now.getTime() + 4 * 3_600_000);
  const night = local.toISOString().slice(0, 10);
  if (local.getUTCHours() >= 6 || (await tx`SELECT 1 FROM harness.day_reads WHERE game = ${rowOf(g.game)} AND parts->0->>'night' = ${night} LIMIT 1`).length) return;
  const days = await tx.unsafe<Array<{ day: string; version: string; content: object }>>(`
    SELECT d.day::text AS day, d.content_version::text AS version, d.${g.column} AS content FROM public.${g.table} d
     WHERE d.day > $1::date AND NOT EXISTS (SELECT 1 FROM harness.day_reads r WHERE r.game = $2 AND r.day = d.day AND r.content_version = d.content_version)
     ORDER BY d.day LIMIT $3`, [releaseDay(now), rowOf(g.game), g.nightly]);
  if (!days.length) return;
  const items = await g.items(tx, days);
  for (const [i, d] of days.entries()) {
    const parts: Row['parts'] = [{ night, calls: 0, items: items[i]!.map(({ key, text }) => ({ key, text })) }];
    await tx`INSERT INTO harness.day_reads (game, day, content_version, state, parts) VALUES (${rowOf(g.game)}, ${d.day}, ${d.version}, 'reading', ${tx.json(parts as never)})
      ON CONFLICT (game, day) DO UPDATE SET content_version = EXCLUDED.content_version, state = 'reading', parts = EXCLUDED.parts, note = '', updated_at = now()`;
  }
}

const put = (tx: Db, g: Looked, r: Row, state: string, note = '') => {
  r.state = state;
  return tx`UPDATE harness.day_reads SET state = ${state}, parts = ${tx.json(r.parts as never)}, note = ${note.slice(0, 500)}, updated_at = now() WHERE game = ${rowOf(g.game)} AND day = ${r.day}::date`;
};

/** What is still to be read of a day, by the reader of this lane. */
const asked = (r: Row, second: boolean): Item[] => r.parts[0].items.filter((i) => (second ? i.first && bad(i.first) && !i.second : !i.first));

/** Takes in the answer of one line. True: its reader is still at it. */
async function hear(tx: Db, g: Looked, lane: { key: string; state: string }, rows: readonly Row[]): Promise<boolean> {
  const second = lane.state === 'second';
  const [open] = await tx<Reading[]>`SELECT * FROM harness.day_readings WHERE game = ${lane.key} AND status = 'reading' FOR UPDATE`;
  if (!open) return false;
  const result = await answerOn(tx, lane.key, open.id, open.made);
  // However long: a reader whose maker holds his work back for days is waited for, not given up. A job that has failed ends it.
  if (result === 'waits') return true;
  if (typeof result === 'string') return false;
  const [record] = await tx<Array<{ model: string | null }>>`SELECT model FROM harness.day_readings WHERE id = ${open.id}`;
  const model = record?.model ?? '';
  if (!/^(claude|gpt)-/.test(model)) return false;
  for (const m of withAnswer(open.made, open.answer!)) {
    const r = rows.find((x) => x.day === m.day && x.state === lane.state);
    if (!r) continue;
    for (const said of m.items) {
      const item = asked(r, second).find((i) => i.key === said.key);
      if (!item || !said.said || (second && !independent(item.first!.model, model))) continue;
      item[second ? 'second' : 'first'] = { ...said.said, model };
    }
    if (asked(r, second).length) continue;
    const weak = r.parts[0].items.filter((i) => i.first && bad(i.first) && (!second || bad(i.second!)));
    if (!second) { r.parts[0].calls = 0; await put(tx, g, r, weak.length ? 'second' : 'good'); continue; }
    const note = weak.map((i) => `${i.key}: ${i.first!.why} / ${i.second!.why}`).join('; ');
    await put(tx, g, r, weak.length ? 'person' : 'good', note);
    if (weak.length) await event(tx, 'warn', `${g.label}, ${r.day}: both readers call it weak. Nothing was changed. ${note}`);
  }
  return false;
}

async function lookAt(tx: Db, g: Looked, now: Date): Promise<void> {
  // Held to the end: nothing more is asked after an owner read "off".
  if ((await policy(tx, g.policy)) !== true) return;
  await discover(tx, g, now);
  const rows = await tx<Row[]>`SELECT day::text AS day, state, parts FROM harness.day_reads WHERE game = ${rowOf(g.game)} AND state IN ('reading', 'second') ORDER BY day FOR UPDATE`;
  const lanes = laneOf(g.game);
  for (const lane of lanes) {
    if (await hear(tx, g, lane, rows)) continue;
    const second = lane.state === 'second';
    for (const r of rows) if (r.state === lane.state && r.parts[0].calls >= MOST_CALLS) await put(tx, g, r, 'unread', `No word that counts after ${MOST_CALLS} calls`);
    const waiting = rows.filter((r) => r.state === lane.state);
    if (!waiting.length) continue;
    const [limits] = await tx<Array<{ calls: number; rests: boolean; able: boolean }>>`
      SELECT (count(*) FILTER (WHERE created_at > now() - interval '24 hours'))::int AS calls,
             coalesce(bool_or(game = ${lane.key} AND status = 'failed' AND finished_at > now() - interval '3 hours'), false) AS rests,
             EXISTS (SELECT 1 FROM harness.worker_skills WHERE skill = ${`day_judge:${g.game}`} AND seen_at > now() - interval '2 hours') AS able
        FROM harness.day_readings WHERE game = ANY(${tx.array(lanes.map((l) => l.key))}::text[])`;
    if (!limits!.able || limits!.rests || !(limits!.calls < Number(await policy(tx, 'days.readers.per_day')))) continue;
    // One call is kept away from one maker, so its entries all had the same first reader.
    const notBy = second ? asked(waiting[0]!, true)[0]!.first!.model : undefined;
    const batch = waiting.filter((r) => !second || asked(r, true)[0]!.first!.model === notBy).slice(0, g.nightly);
    for (const r of batch) { r.parts[0].calls += 1; await put(tx, g, r, r.state); }
    await handToJudge(tx, lane.key, releaseDay(now), batch.map((r) => ({ day: r.day, number: 1, contentVersion: 1, content: {} })), batch.map((r) => asked(r, second).map(({ key, text }) => ({ key, text }))),
      { kept: new Map(), seen: '' }, { tries: 1, agent: lane.agent, input: { game: g.game, ...(notBy && { not_by: notBy }) } });
  }
}

/** One round, in the caller's transaction. */
export async function lookRound(tx: Db, now: Date): Promise<void> {
  await tx`SELECT set_config('lock_timeout', '3s', true), set_config('statement_timeout', '20s', true)`;
  const [lock] = await tx<Array<{ got: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('stored-days-look')) AS got`;
  if (!lock?.got) return gaveWay();
  for (const g of LOOKED) await lookAt(tx, g, now);
}
export async function storedDaysRound(now = new Date()): Promise<void> {
  const [on] = await sql`SELECT 1 FROM harness.policies WHERE key = ANY(${sql.array(LOOKED.map((g) => g.policy))}::text[]) AND value = 'true'::jsonb LIMIT 1`;
  if (on) await sql.begin((t) => lookRound(t as unknown as Db, now));
}
