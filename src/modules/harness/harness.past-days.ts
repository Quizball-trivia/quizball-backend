import { sql } from '../../db/index.js';
import type { PoolRow } from './harness.game-shelves.js';

// Friends' games take rounds of daily games that were played long ago, each game its own way (harness.duel-days.ts,
// harness.room-days.ts). The same for all of them: which days to look at, who of what came in is asked, and that no
// word of the Quality Reader counts for other words than those he read.

export type Db = typeof sql;
/** A round is asked elsewhere this long after its day, when nobody plays that day for the table any more. */
export const DAYS_AGO = 30;
/** With a new number every day is looked at again: for when what may come in, or how two alike are told, has changed. */
const RULES = 1;

/** One go for one game, by one server at a time. Null: another one is at it. */
export async function alone<T>(game: string, work: (tx: Db) => Promise<T>): Promise<T | null> {
  return (await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    const [lock] = await tx<Array<{ mine: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${`harness_past_days:${game}`})) AS mine`;
    return lock!.mine ? work(tx) : null;
  })) as T | null;
}

/**
 * The days that are old enough and were not looked at as they are now, the newest first. Whatever changes a day gives its
 * row a new xmin, whoever wrote it and however long that took. `loaded` is SQL that says how what a person loaded stands:
 * with that another round may be a repeat. (The names and pieces of SQL are the callers' own.)
 */
export async function daysToLookAt<T>(tx: Db, from: { game: string; table: string; columns: string; loaded: string }, today: string, most: number): Promise<Array<T & { day: string; version: string }>> {
  return tx.unsafe<Array<T & { day: string; version: string }>>(`
    WITH l AS MATERIALIZED (SELECT concat_ws(':', ${RULES}, (${from.loaded})) AS loaded)
    SELECT d.day::text AS day, l.loaded || ':' || d.xmin AS version, ${from.columns} FROM public.${from.table} d CROSS JOIN l
      LEFT JOIN harness.past_days p ON p.game = $1 AND p.day = d.day
     WHERE d.day < $2::date - ${DAYS_AGO} AND p.version IS DISTINCT FROM l.loaded || ':' || d.xmin
     ORDER BY d.day DESC LIMIT ${most}`, [from.game, today]) as unknown as Promise<Array<T & { day: string; version: string }>>;
}

export async function lookedAt(tx: Db, game: string, days: ReadonlyArray<{ day: string; version: string }>): Promise<void> {
  await tx`
    INSERT INTO harness.past_days (game, day, version) SELECT ${game}, * FROM unnest(${days.map((d) => d.day)}::text[]::date[], ${days.map((d) => d.version)}::text[])
    ON CONFLICT (game, day) DO UPDATE SET version = excluded.version, looked_at = now()`;
}

/** What came in from a past day. `good`: read and called good, without a doubt, and nothing else speaks against it. */
export interface Came { id: string; enabled: boolean; held: string | null; good: boolean; twins: readonly string[] }
export interface Standing { enabled: boolean; held: string | null }

/**
 * Pure: who is asked. Of rounds that ask the same only one: what a person loaded comes first, then the one that is asked
 * already, then the first in the list. A round that lacks a language is held by that and nothing else.
 */
export function whoIsAsked(came: readonly Came[], loaded: Iterable<string>, on: boolean): Map<string, Standing> {
  const twins = new Map<string, string[]>();
  const pair = (a: string, b: string) => void (twins.get(a) ?? twins.set(a, []).get(a)!).push(b);
  for (const r of came) for (const other of r.twins) { pair(r.id, other); pair(other, r.id); }
  const asked = new Set(loaded);
  const taken = (id: string) => (twins.get(id) ?? []).some((other) => asked.has(other));
  for (const r of [...came].sort((a, b) => Number(b.enabled) - Number(a.enabled))) if (on && r.good && r.held !== 'language' && !taken(r.id)) asked.add(r.id);
  return new Map(came.map((r) => [r.id, { enabled: asked.has(r.id), held: r.held === 'language' ? 'language' : !asked.has(r.id) && taken(r.id) ? 'repeat' : null }]));
}

export interface Moved { asked: number; out: number }

/** Sets who is asked. One that is not asked yet is only let in when `reworded` does not name it: what was said of it was said of these very words. */
export async function letIn(came: Came[], loaded: Iterable<string>, on: boolean, reworded: (ids: string[]) => Promise<ReadonlySet<string>>, write: (changed: Array<Standing & { id: string }>) => Promise<unknown>): Promise<Moved> {
  const sure = new Set(came.filter((r) => r.enabled).map((r) => r.id));
  let now = whoIsAsked(came, loaded, on);
  for (;;) {
    const unsure = [...now].filter(([id, s]) => s.enabled && !sure.has(id)).map(([id]) => id);
    if (unsure.length === 0) break;
    const other = await reworded(unsure);
    for (const id of unsure) sure.add(id);
    for (const r of came) if (other.has(r.id)) r.good = false;
    now = whoIsAsked(came, loaded, on);
  }
  const changed = came.flatMap((r) => { const s = now.get(r.id)!; return s.enabled !== r.enabled || s.held !== r.held ? [{ id: r.id, ...s, was: r.enabled }] : []; });
  if (changed.length > 0) await write(changed);
  return { asked: changed.filter((c) => c.enabled && !c.was).length, out: changed.filter((c) => !c.enabled && c.was).length };
}

/** What the reader reads of stored sets, by id. */
export async function wordsOf(rows: readonly PoolRow[]): Promise<Map<string, string>> {
  const [{ poolItems }, { readWords }] = await Promise.all([import('./harness.game-shelves.js'), import('./harness.quality.js')]);
  const items = await poolItems(rows);
  return new Map(rows.map((r, i) => [r.item_id, readWords(items[i]!)]));
}

/** Those of these sets whose reading is of other words than they have now. It goes, so they are read again. */
export async function readOtherwise(tx: Db, place: { game: string; shelf: string }, rows: readonly PoolRow[]): Promise<string[]> {
  const { readWords } = await import('./harness.quality.js');
  const now = await wordsOf(rows);
  const said = await tx<Array<{ item_id: string; title: string; lines: Parameters<typeof readWords>[0]['lines'] }>>`
    SELECT item_id, title, lines FROM harness.quality_readings WHERE game = ${place.game} AND shelf = ${place.shelf} AND item_id = ANY(${rows.map((r) => `${r.game}:${r.item_id}`)}::text[])`;
  const was = new Map(said.map((s) => [s.item_id, readWords(s)]));
  const other = rows.filter((r) => was.get(`${r.game}:${r.item_id}`) !== now.get(r.item_id));
  await forget(tx, place, other.map((r) => `${r.game}:${r.item_id}`));
  return other.map((r) => r.item_id);
}

/** What was said of these no longer holds. */
export async function forget(tx: Db, place: { game: string; shelf: string }, ids: readonly string[]): Promise<void> {
  if (ids.length > 0) await tx`DELETE FROM harness.quality_readings WHERE game = ${place.game} AND shelf = ${place.shelf} AND item_id = ANY(${[...ids]}::text[])`;
}
