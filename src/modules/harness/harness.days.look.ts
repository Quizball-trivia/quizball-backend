import { sql } from '../../db/index.js';
import { abandon, AGENT, answerOn, event, handToJudge, type Reading, type Said, withAnswer } from './harness.days.judge.js';
import type { JudgedItem, MadeDay } from './harness.days.facts.js';
import { makerOf, policy, todayOf } from './harness.days.drawn.js';
import { coverage, independent, makerOfModel } from './harness.days.readers.js';
import { gaveWay } from './harness.rounds.js';

// The Day Judge reads the stored days nobody has read: those from before he began, and those changed since. Some each night, the
// soonest first. He only looks. What he calls weak is read by an AI of another maker, who is not told. What both call weak is
// written down for a person, and so is what the second had no time for within a day. No day is changed. Both come after the work on new days.
//
// One row in harness.day_reads for each day, as look/<game>, with the version that was read. A puzzle he knows is not asked again.

type Db = typeof sql;
type LookGame = 'shared-player' | 'tenable' | 'dato-falso' | 'card-detective' | 'conexiones' | 'buscaminas';
type Stored = Pick<MadeDay, 'day' | 'content' | 'apart'>;
interface Looked { game: LookGame; policy: string; items(tx: Db, rows: readonly Stored[]): Promise<JudgedItem[][]>; /** What a puzzle is known by. */ known(i: JudgedItem): string }
const look = (game: LookGame, known: Looked['known'] = (i) => i.text): Looked => ({ game, policy: `days.${game}.judge.stored`, items: (tx, rows) => makerOf(game)!.items(tx, rows), known });
export const LOOKED: readonly Looked[] = [
  // Two clubs stay as good a question when one more footballer counts.
  look('shared-player', (i) => i.key), look('tenable'), look('dato-falso'), look('card-detective'), look('conexiones'), look('buscaminas'),
];
export const rowOf = (game: string): string => `look/${game}`;
const LANE = 'look:';
const laneOf = (game: string) => [{ key: LANE + game, agent: AGENT, state: 'reading' }, { key: `${LANE}${game}/second`, agent: 'day-judge-second', state: 'second' }] as const;
type Lane = ReturnType<typeof laneOf>[number];
/** Calls in 24 hours for all these games together. */
const PER_DAY = 'days.stored.per_day';
/** Days of a game that wait to be read at most, and those of one call. */
const NIGHTLY = 12, A_CALL = 4;
/** Readings of one day that brought no word of it. After them it is left unread. */
const MOST_CALLS = 3;
const SECOND_HOURS = 24, HOUR = 3_600_000;
/** Closed by this look itself: nobody failed, so nobody has to rest. */
const OF_NO_USE = 'of no use any more';

type Word = Said & { model: string };
interface Item { key: string; text: string; first?: Word; second?: Word }
interface Row { day: string; version: string; state: string; parts: [{ night: string; calls: number; since: string; items: Item[] }] }
const bad = (v: Said) => v.verdict === 'weak' || !!v.doubt;

/** The day was read as it is now: d is the game's own row. */
const JUDGED = `EXISTS (SELECT 1 FROM harness.day_readings r CROSS JOIN LATERAL jsonb_array_elements(r.made) m
  WHERE r.game = $1 AND r.status = 'done' AND r.result->'stored' ? d.day::text AND m->>'day' = d.day::text AND m->>'version' = d.content_version::text)`;

/** Once a night: the next days nobody has read as they are, and those an earlier night left unread. `waiting`: days still to be read. */
async function discover(tx: Db, g: Looked, now: Date, waiting: number): Promise<void> {
  const local = new Date(now.getTime() + 4 * 3_600_000);
  const night = local.toISOString().slice(0, 10);
  if (waiting >= NIGHTLY || local.getUTCHours() >= 6 || (await tx`SELECT 1 FROM harness.day_reads WHERE game = ${rowOf(g.game)} AND parts->0->>'night' = ${night} LIMIT 1`).length) return;
  const { table, column, apart } = makerOf(g.game)!;
  const days = await tx.unsafe<Array<Stored & { version: string }>>(`
    SELECT d.day::text AS day, d.content_version::text AS version, d.${column} AS content ${apart ? `, jsonb_build_object('${apart}', d.${apart}) AS apart` : ''} FROM public.${table} d
     WHERE d.day > $2::date AND NOT ${JUDGED} AND NOT EXISTS (SELECT 1 FROM harness.day_reads r WHERE r.game = $3 AND r.day = d.day AND r.content_version = d.content_version AND r.state <> 'unread')
     ORDER BY d.day LIMIT ${NIGHTLY - waiting}`, [g.game, todayOf(g.game, now), rowOf(g.game)]);
  if (!days.length) return;
  const said = await tx<Array<JudgedItem & { said: Said; model: string }>>`
    SELECT i->>'key' AS key, i->>'text' AS text, i->'said' AS said, r.model FROM harness.day_readings r CROSS JOIN LATERAL jsonb_array_elements(r.made) m CROSS JOIN LATERAL jsonb_array_elements(m->'items') i
     WHERE r.game IN (${g.game}, ${laneOf(g.game)[0].key}) AND r.status = 'done' AND r.model IS NOT NULL AND i ? 'said' AND r.created_at > now() - interval '60 days' ORDER BY r.created_at`;
  // A word of a maker nobody knows could never get a second reader.
  const words = new Map(said.filter((s) => makerOfModel(s.model)).map((s) => [g.known(s), { ...s.said, model: s.model }]));
  const items = await g.items(tx, days);
  for (const [i, d] of days.entries()) {
    const read = items[i]!.map((item): Item => { const first = words.get(g.known(item)); return { key: item.key, text: item.text, ...(first && { first }) }; });
    const parts: Row['parts'] = [{ night, calls: 0, since: now.toISOString(), items: read }];
    const state = read.some((x) => !x.first) ? 'reading' : read.some((x) => bad(x.first!)) ? 'second' : 'good';
    await tx`INSERT INTO harness.day_reads (game, day, content_version, state, parts) VALUES (${rowOf(g.game)}, ${d.day}, ${d.version}, ${state}, ${tx.json(parts as never)})
      ON CONFLICT (game, day) DO UPDATE SET content_version = EXCLUDED.content_version, state = EXCLUDED.state, parts = EXCLUDED.parts, note = '', updated_at = now()`;
  }
}

const put = (tx: Db, g: Looked, r: Row, state: string, note = '') => {
  r.state = state;
  return tx`UPDATE harness.day_reads SET state = ${state}, parts = ${tx.json(r.parts as never)}, note = ${note.slice(0, 500)}, updated_at = now() WHERE game = ${rowOf(g.game)} AND day = ${r.day}::date`;
};
async function toPerson(tx: Db, g: Looked, r: Row, who: string, weak: readonly Item[]): Promise<void> {
  const note = `${who}: ${weak.map((i) => [i.first!.doubt || i.first!.why, i.second && (i.second.doubt || i.second.why)].filter(Boolean).join(' / ')).join('; ')}`;
  await put(tx, g, r, 'person', note);
  await event(tx, 'warn', `${makerOf(g.game)!.label}, ${r.day}: nothing was changed. ${note}`);
}

/** What is still to be read of a day, by the reader of this lane. */
const asked = (r: Row, second: boolean): Item[] => r.parts[0].items.filter((i) => (second ? i.first && bad(i.first) && !i.second : !i.first));
/** The day an open reading was asked about, as it was then. One that changed meanwhile is another day. */
const same = (m: Reading['made'][number], r: Row): boolean => r.day === m.day && r.version === String(m.row.contentVersion);

/** Takes in the answer of one line, or returns the reading its reader is still at. */
async function hear(tx: Db, g: Looked, lane: Lane, rows: readonly Row[], now: Date): Promise<Reading | null> {
  const second = lane.state === 'second';
  const [open] = await tx<Reading[]>`SELECT *, created_at < now() - interval '24 hours' AS old FROM harness.day_readings WHERE game = ${lane.key} AND status = 'reading' FOR UPDATE`;
  if (!open) return null;
  const result = await answerOn(tx, lane.key, open.id, open.made);
  if (result === 'waits') return open;
  if (typeof result === 'string') return null;
  const [record] = await tx<Array<{ model: string | null }>>`SELECT model FROM harness.day_readings WHERE id = ${open.id}`;
  const model = record?.model ?? '';
  if (!makerOfModel(model)) return null;
  for (const m of withAnswer(open.made, open.answer!)) {
    const r = rows.find((x) => same(m, x) && x.state === lane.state);
    if (!r) continue;
    for (const said of m.items) {
      const item = asked(r, second).find((i) => i.key === said.key && i.text === said.text);
      if (!item || !said.said || (second && !independent(item.first!.model, model))) continue;
      item[second ? 'second' : 'first'] = { ...said.said, model };
    }
    if (asked(r, second).length) { await put(tx, g, r, r.state); continue; }
    const weak = r.parts[0].items.filter((i) => i.first && bad(i.first) && (!second || bad(i.second!)));
    if (!weak.length) await put(tx, g, r, 'good');
    else if (second) await toPerson(tx, g, r, 'Both readers call it weak', weak);
    else { Object.assign(r.parts[0], { calls: 0, since: now.toISOString() }); await put(tx, g, r, 'second'); }
  }
  return null;
}

/** The days still being read. One that was changed meanwhile is not among them: the next night finds it as it is now. */
const waitingOf = (tx: Db, g: Looked): Promise<Row[]> => tx.unsafe<Row[]>(`
  SELECT r.day::text AS day, r.content_version::text AS version, r.state, r.parts FROM harness.day_reads r JOIN public.${makerOf(g.game)!.table} d ON d.day = r.day AND d.content_version = r.content_version
   WHERE r.game = $1 AND r.state IN ('reading', 'second') ORDER BY r.day FOR UPDATE OF r`, [rowOf(g.game)]);

async function lookAt(tx: Db, g: Looked, now: Date): Promise<void> {
  // Held to the end: nothing more is asked after an owner read "off".
  if ((await policy(tx, g.policy)) !== true) return;
  const lanes = laneOf(g.game);
  const today = todayOf(g.game, now);
  const open = await waitingOf(tx, g);
  for (const r of open) if (r.day <= today) await put(tx, g, r, 'late', 'Players got it before its reading ended');
  const busy = new Set<string>();
  for (const lane of lanes) {
    const reading = await hear(tx, g, lane, open, now);
    for (const r of open) {
      if (r.state === 'second' && lane.state === 'second' && now.getTime() - Date.parse(r.parts[0].since) >= SECOND_HOURS * HOUR)
        await toPerson(tx, g, r, 'Only the Day Judge calls it weak, a reader of another maker had no time within a day', r.parts[0].items.filter((i) => i.first && bad(i.first) && (!i.second || bad(i.second))));
    }
    if (!reading) continue;
    // Nobody took it for a day, or every day it asks about is settled or changed: the next ones must not wait behind it.
    if (reading.old || !reading.made.some((m) => open.some((r) => same(m, r) && r.state === lane.state))) await abandon(tx, lane.key, OF_NO_USE);
    else busy.add(lane.key);
  }
  await discover(tx, g, now, open.filter((r) => r.state === 'reading').length);
  const rows = await waitingOf(tx, g);
  for (const lane of lanes) {
    if (busy.has(lane.key)) continue;
    const second = lane.state === 'second';
    for (const r of rows) if (!second && r.state === lane.state && r.parts[0].calls >= MOST_CALLS) await put(tx, g, r, 'unread', `No word that counts after ${MOST_CALLS} calls. It is asked again another night`);
    const waiting = rows.filter((r) => r.state === lane.state);
    if (!waiting.length) continue;
    // All the games together: what is stored must not take the readers away from the days that are new.
    const [limits] = await tx<Array<{ calls: number; behind: number; rests: boolean; able: boolean }>>`
      SELECT (count(*) FILTER (WHERE created_at > now() - interval '24 hours'))::int AS calls,
             (SELECT count(*) FROM harness.day_reads WHERE starts_with(game, ${rowOf('')}) AND state = 'second' AND (parts->0->>'since')::timestamptz > ${new Date(now.getTime() - SECOND_HOURS * HOUR)})::int AS behind,
             coalesce(bool_or(game = ${lane.key} AND status = 'failed' AND error IS DISTINCT FROM ${OF_NO_USE} AND finished_at > now() - interval '3 hours'), false) AS rests,
             EXISTS (SELECT 1 FROM harness.worker_skills WHERE skill = ${`day_judge:${g.game}`} AND seen_at > now() - interval '2 hours') AS able
        FROM harness.day_readings WHERE starts_with(game, ${LANE}) AND created_at > now() - interval '48 hours'`;
    const most = Number(await policy(tx, PER_DAY));
    // A third is the second reader's, whose day is running. While he is that far behind, nothing new is begun.
    const his = Math.ceil(most / 3);
    if (!limits!.able || limits!.rests || !(limits!.calls < (second ? most : most - his)) || (!second && limits!.behind >= his * A_CALL)) continue;
    // One call is kept away from one maker: of a day whose puzzles were read by both, the others wait for the next call.
    const notBy = second ? asked(waiting[0]!, true)[0]?.first!.model : undefined;
    const batch = waiting.map((r) => ({ r, items: asked(r, second).filter((i) => !second || makerOfModel(i.first!.model) === makerOfModel(notBy)) })).filter((b) => b.items.length).slice(0, A_CALL);
    if (!batch.length) continue;
    for (const { r } of batch) { r.parts[0].calls += 1; await put(tx, g, r, r.state); }
    await handToJudge(tx, lane.key, today, batch.map(({ r }) => ({ day: r.day, number: 1, contentVersion: Number(r.version), content: {} })), batch.map((b) => b.items.map(({ key, text }) => ({ key, text }))),
      { kept: new Map(), seen: '' }, { tries: 1, agent: lane.agent, priority: 6, input: { game: g.game, stored: true, ...(notBy && { not_by: notBy }) } });
  }
}

/** One round, in the caller's transaction. */
export async function lookRound(tx: Db, now: Date, only: readonly Looked[] = LOOKED): Promise<void> {
  await tx`SELECT set_config('lock_timeout', '3s', true), set_config('statement_timeout', '20s', true)`;
  const [lock] = await tx<Array<{ got: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('stored-days-look')) AS got`;
  if (!lock?.got) return gaveWay();
  for (const g of only) await lookAt(tx, g, now);
}
/** Each game in a transaction of its own, so one that fails does not hold up the others. The one that waited longest comes first: they share the calls of a day. */
export async function storedDaysRound(now = new Date()): Promise<void> {
  const on = (await sql<Array<{ key: string }>>`SELECT key FROM harness.policies WHERE key = ANY(${sql.array(LOOKED.map((g) => g.policy))}::text[]) AND value = 'true'::jsonb`).map((r) => r.key);
  const failed: string[] = [];
  if (!on.length) return;
  const last = new Map((await sql<Array<{ game: string; at: Date }>>`SELECT split_part(substr(game, ${LANE.length + 1}), '/', 1) AS game, max(created_at) AS at FROM harness.day_readings WHERE starts_with(game, ${LANE}) GROUP BY 1`).map((r) => [r.game, r.at.getTime()]));
  for (const g of LOOKED.filter((x) => on.includes(x.policy)).sort((a, b) => (last.get(a.game) ?? 0) - (last.get(b.game) ?? 0))) await sql.begin((t) => lookRound(t as unknown as Db, now, [g])).catch((err: unknown) => { failed.push(`${g.game}: ${err instanceof Error ? err.message : String(err)}`); });
  if (failed.length) throw new Error(failed.join('; '));
}

export const isLooked = (game: string) => LOOKED.some((g) => g.game === game);
const words = (who: string, v: Said) => `${who}: ${v.verdict}${v.right === null ? '' : `, about ${v.right} of 100 would get it right`}.${[v.why, v.doubt && `Doubt: ${v.doubt}`].filter(Boolean).map((x) => ` ${x}`).join('')}`;
/** What was said of the puzzles of a stored day, by the place of each, in words for people. Empty when this look has not read it as it is. */
export async function lookNotes(game: string, day: string): Promise<Map<number, string>> {
  if (!isLooked(game)) return new Map();
  const [row] = await sql.unsafe<Row[]>(`SELECT r.day::text AS day, r.content_version::text AS version, r.state, r.parts FROM harness.day_reads r JOIN public.${makerOf(game)!.table} d ON d.day = r.day AND d.content_version = r.content_version WHERE r.game = $1 AND r.day = $2::date`, [rowOf(game), day]);
  return new Map((row?.parts[0].items ?? []).flatMap((i, at) => (i.first ? [[at, [words('Day Judge', i.first), i.second ? words('Second reader', i.second) : bad(i.first) && row!.state === 'second' ? 'Waits for the second reader.' : ''].filter(Boolean).join(' ')] as const] : [])));
}
/** The stored days of a game this look found weak and nobody found good since. */
export async function looksWeak(game: string, days: readonly string[]): Promise<Set<string>> {
  if (!isLooked(game) || !days.length) return new Set();
  const rows = await sql.unsafe<Array<{ day: string }>>(`SELECT r.day::text AS day FROM harness.day_reads r JOIN public.${makerOf(game)!.table} d ON d.day = r.day AND d.content_version = r.content_version WHERE r.game = $1 AND r.state IN ('second', 'person') AND r.day = ANY($2::date[])`, [rowOf(game), [...days]]);
  return new Set(rows.map((r) => r.day));
}

export interface ComingDays { game: string; stored: number; looked_at: number; weak: number; next_unread: string | null }
/** Of the days of the next month: how many somebody has looked at as they are now. Only games whose days a script makes: those of the others are read while they are written. */
export async function comingDays(now: Date = new Date()): Promise<ComingDays[]> {
  const out: ComingDays[] = [];
  for (const { game } of LOOKED) {
    const { label, table } = makerOf(game)!;
    const [row] = await sql.unsafe<Array<Omit<ComingDays, 'game'>>>(`
      SELECT count(*)::int AS stored, count(*) FILTER (WHERE x.seen)::int AS looked_at, count(*) FILTER (WHERE x.state IN ('second', 'person'))::int AS weak, (min(x.day) FILTER (WHERE NOT x.seen))::text AS next_unread
        FROM (SELECT d.day, l.state, ${JUDGED} OR coalesce(l.state IN ('good', 'second', 'person'), false) AS seen FROM public.${table} d
                LEFT JOIN harness.day_reads l ON l.game = $2 AND l.day = d.day AND l.content_version = d.content_version WHERE d.day > $3::date AND d.day <= $3::date + 30) x`, [game, rowOf(game), todayOf(game, now)]);
    out.push({ game: label, ...row! });
  }
  for (const [game, c] of await coverage(now)) out.push({ game: makerOf(game)?.label ?? { 'football-race': 'Horserace', codenames: 'Codenames', draft: 'Football Draft' }[game] ?? game, stored: c.days, looked_at: c.days - c.unread, weak: c.bad + c.second + c.person.length, next_unread: c.next });
  return out;
}
