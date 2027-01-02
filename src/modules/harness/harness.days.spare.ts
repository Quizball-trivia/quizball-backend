import type { sql } from '../../db/index.js';
import { noteWeak } from './harness.days.weak.js';
import { addDays } from '../buscaminas/buscaminas.days.js';
import { codeOf } from '../new-games/new-games.code.js';
import type { DayMaker, MadeDay } from './harness.days.facts.js';
import { daysWithWeak } from './harness.days.judge.js';
import { canBeUndone, heldBy, moveDay, NO_PLACE } from './harness.wishes.days.js';

// A day that is near and has nothing good to show gets one that waits further away: the last stored day comes forward, whole,
// and HQ makes a new one for the place it leaves. Only what nobody has played, asked for, marked, doubted or put right is taken.

type Db = typeof sql;

/** Nothing nearer is taken: its own place has to be filled again in good time. */
const SPARE_FROM = 7;
/** So many days are looked at together, the last ones first, and of these the one that sits best beside its new neighbours comes. */
const LOOKED_AT = 14;
const breaks = (bad: number) => Math.floor(bad / NO_PLACE);

/** A stored day in the place of one that had none. `repeats`: it breaks a rest of its game, and came because the day would have been empty. */
export interface Spare { day: string; from: string; repeats?: true }
export type PlayedDays = (from: string) => Promise<ReadonlySet<string>>;

/** Pure: in which order the stored days, the last one first, are tried. `bad`: how badly each would sit there. Those that break a rule of the game come last, the one that repeats least first. */
export const spareOrder = (days: readonly string[], bad: (from: string) => number): Array<{ from: string; bad: number }> =>
  days.map((from, i) => ({ from, bad: bad(from), batch: Math.floor(i / LOOKED_AT) }))
    .sort((a, b) => breaks(a.bad) - breaks(b.bad) || (a.bad < NO_PLACE ? a.batch - b.batch : 0) || a.bad - b.bad || (a.from < b.from ? 1 : -1))
    .map(({ from, bad: b }) => ({ from, bad: b }));

/**
 * Puts stored days in the places of `days`, which have none, and says which came where; a day that is not named had none to spare.
 * `empty`: players would stand before nothing, so the one that repeats least comes when every one of them breaks a rest of the game;
 * of two such days (today and tomorrow) neither takes the only one that is good for the other. Runs under the game's own lock, in a
 * transaction of its round.
 */
export async function bringSpares(tx: Db, game: string, maker: DayMaker, days: readonly string[], today: string, playedDays: PlayedDays, empty = false): Promise<Spare[]> {
  // What this game keeps beside its days has to follow, and nobody has said how.
  if (days.length === 0 || (maker.stored && !maker.moved)) return [];
  // The same lock as an answer being added or taken out: both hold a day and its notes.
  await tx`SELECT pg_advisory_xact_lock(hashtext('harness_answer_adds'))`;
  const first = addDays(today, SPARE_FROM);
  const rows = await tx.unsafe<Array<{ day: string; number: number }>>(`SELECT day::text AS day, number FROM public.${maker.table} WHERE day >= $1::date ORDER BY day DESC FOR UPDATE`, [first]);
  const all = rows.map((r) => r.day);
  const out = new Set([
    ...(await heldBy(tx, game, all)).map((h) => h.day), ...(await daysWithWeak(game, maker.table, all, tx)), ...(await playedDays(first)),
    ...(await tx<Array<{ day: string }>>`SELECT day::text AS day FROM harness.hurt_days WHERE game = ${game} AND day = ANY(${tx.array(all)}::date[]) AND state IN ('found', 'asked', 'person')`).map((r) => r.day),
    ...(await canBeUndone(tx, game, all)),
  ]);
  const free = new Map(rows.filter((r) => !out.has(r.day)).map((r) => [r.day, r.number]));
  const moved = maker.moved && ((a: string, b: string) => maker.moved!(tx, a, b));
  const order = async (day: string) => { const unfit = await maker.unfit?.(tx, today); return spareOrder([...free.keys()], (d) => unfit?.(d, day) ?? 0); };
  /** False: it asks what a day near its new place asks, and stands where it was. */
  const put = async (from: string, day: string): Promise<boolean> => {
    // The days of a game are numbered one after the other.
    const number = free.get(from)! - Math.round((Date.parse(from) - Date.parse(day)) / 86_400_000);
    await moveDay(tx, game, maker.table, from, day, number, moved);
    // Asked once it stands there: of a day that is stored only the new games can say whether another one near it asks the same.
    if (codeOf(game) && maker.spoilt) {
      const [r] = await tx.unsafe<Array<{ version: string; content: object; apart: Record<string, object> | null }>>(`
        SELECT content_version::text AS version, ${maker.column} AS content, ${maker.apart ? `jsonb_build_object('${maker.apart}', ${maker.apart})` : 'NULL::jsonb'} AS apart FROM public.${maker.table} WHERE day = $1::date`, [day]);
      const here: MadeDay = { day, number, contentVersion: Number(r!.version), content: r!.content, ...(r!.apart && { apart: r!.apart }) };
      if ((await maker.spoilt(tx, [here])).has(day)) { await moveDay(tx, game, maker.table, day, from, free.get(from)!, moved); return false; }
    }
    return true;
  };
  const bring = async (day: string, good: boolean): Promise<Spare | null> => {
    for (const { from, bad } of await order(day)) {
      if (good && bad >= NO_PLACE) return null;
      if (!(await put(from, day))) continue;
      free.delete(from);
      return { day, from, ...(bad >= NO_PLACE && { repeats: true as const }) };
    }
    return null;
  };
  /** One that came although it repeats what its neighbours ask is below the bar. */
  const noteRepeats = async (spares: readonly Spare[]) => {
    for (const { day } of spares.filter((s) => s.repeats)) {
      const [r] = await tx.unsafe<Array<{ version: string }>>(`SELECT content_version::text AS version FROM public.${maker.table} WHERE day = $1::date`, [day]);
      if (r) await noteWeak(tx, game, day, r.version, 'a spare day that repeats what a day near it asks');
    }
  };
  const [one, two, ...more] = days;
  if (empty && two && more.length === 0) {
    const tried = await order(one!);
    // Only when none is good for the first day it takes one that repeats, and still leaves the second its good one.
    const good = tried.filter((d) => d.bad < NO_PLACE);
    for (const { from, bad } of good.length ? good : tried) {
      await tx.unsafe('SAVEPOINT two_days');
      const number = free.get(from)!;
      if (await put(from, one!)) {
        free.delete(from);
        const other = await bring(two, true);
        if (other) {
          const both = [{ day: one!, from, ...(bad >= NO_PLACE && { repeats: true as const }) }, other];
          await noteRepeats(both);
          return both;
        }
      }
      await tx.unsafe('ROLLBACK TO SAVEPOINT two_days');
      free.set(from, number);
    }
  }
  const came: Spare[] = [];
  for (const day of days) { const it = await bring(day, !empty); if (it) came.push(it); }
  await noteRepeats(came);
  return came;
}
