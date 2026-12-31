import type { sql } from '../../db/index.js';
import { addDays } from '../buscaminas/buscaminas.days.js';
import { codeOf } from '../new-games/new-games.code.js';
import type { DayMaker, MadeDay } from './harness.days.facts.js';
import { daysWithWeak } from './harness.days.judge.js';
import { heldBy, moveDay, NO_PLACE } from './harness.wishes.days.js';

// A day that is near and has nothing good to show gets one that waits further away: the last stored day comes forward, whole,
// and HQ makes a new one for the place it leaves. Only what nobody has played, asked for, marked, doubted or put right is taken.

type Db = typeof sql;

/** Nothing nearer is taken: its own place has to be filled again in good time. */
const SPARE_FROM = 7;
/** So many days are looked at together, the last ones first, and of these the one that sits best beside its new neighbours comes. */
const LOOKED_AT = 14;

/** Pure: in which order the stored days are tried. `bad`: how badly each would sit there; one that breaks a rule of the game never comes. */
export const spareOrder = (days: readonly string[], bad: (from: string) => number): string[] =>
  days.map((day) => ({ day, bad: bad(day) })).filter((d) => d.bad < NO_PLACE).sort((a, b) => a.bad - b.bad || (a.day < b.day ? 1 : -1)).map((d) => d.day);

/**
 * Puts a stored day in the place of `day`, which has none, and says which one it was; null when there is none to spare. Runs under
 * the game's own lock, in a transaction of its round.
 */
export async function bringSpare(tx: Db, game: string, maker: DayMaker, day: string, today: string, playedDays: (from: string) => Promise<ReadonlySet<string>>): Promise<string | null> {
  // What this game keeps beside its days has to follow, and nobody has said how.
  if (maker.stored && !maker.moved) return null;
  // The same lock as an answer being added or taken out: both hold a day and its notes.
  await tx`SELECT pg_advisory_xact_lock(hashtext('harness_answer_adds'))`;
  const from = addDays(today, SPARE_FROM);
  const unfit = await maker.unfit?.(tx, today);
  for (let before = '9999-12-31', more = true; more;) {
    const rows = await tx.unsafe<Array<{ day: string; number: number; version: string; content: object; apart: Record<string, object> | null }>>(`
      SELECT day::text AS day, number, content_version::text AS version, ${maker.column} AS content, ${maker.apart ? `jsonb_build_object('${maker.apart}', ${maker.apart})` : 'NULL::jsonb'} AS apart
        FROM public.${maker.table} WHERE day >= $1::date AND day < $2::date ORDER BY day DESC LIMIT ${LOOKED_AT} FOR UPDATE`, [from, before]);
    if (rows.length === 0) return null;
    more = rows.length === LOOKED_AT;
    before = rows.at(-1)!.day;
    const days = rows.map((r) => r.day);
    const out = new Set([
      ...(await heldBy(tx, game, days)).map((h) => h.day), ...(await daysWithWeak(game, maker.table, days, tx)), ...(await playedDays(from)),
      ...(await tx<Array<{ day: string }>>`SELECT day::text AS day FROM harness.hurt_days WHERE game = ${game} AND day = ANY(${tx.array(days)}::date[]) AND state IN ('found', 'asked', 'person')`).map((r) => r.day),
      // Its undo is written down under its day (harness.days.remake.ts).
      ...(await tx<Array<{ day: string }>>`SELECT day::text AS day FROM harness.replaced_days WHERE game = ${game} AND day = ANY(${tx.array(days)}::date[]) AND undone_at IS NULL`).map((r) => r.day),
    ]);
    for (const spare of spareOrder(days.filter((d) => !out.has(d)), (d) => unfit?.(d, day) ?? 0)) {
      const row = rows.find((r) => r.day === spare)!;
      // The days of a game are numbered one after the other.
      const number = row.number - Math.round((Date.parse(spare) - Date.parse(day)) / 86_400_000);
      const here: MadeDay = { day, number, contentVersion: Number(row.version), content: row.content, ...(row.apart && { apart: row.apart }) };
      const moved = maker.moved && ((a: string, b: string) => maker.moved!(tx, a, b));
      await moveDay(tx, game, maker.table, spare, day, number, moved);
      // Asked once it stands there: of a day that is stored only the new games can say whether another one near it asks the same.
      if (!codeOf(game) || !(await maker.spoilt?.(tx, [here]))?.has(day)) return spare;
      await moveDay(tx, game, maker.table, day, spare, row.number, moved);
    }
  }
  return null;
}
