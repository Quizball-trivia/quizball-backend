import type { sql } from '../../db/index.js';
import { addDays } from '../buscaminas/buscaminas.days.js';

// A weak day: its maker found nothing that met its own bar, lowered it and stored what it had. Nothing of the day itself says so,
// so it is noted as an event. The count is of stored days: one made anew since has another version and drops out.

type Db = typeof sql;
export const WEAK_LINE = 'days.weak.line';
export const AHEAD_DAYS = 30;

export const noteWeak = (tx: Db, game: string, day: string, version: string | number, why: string) =>
  tx`INSERT INTO harness.events (type, level, data, message) VALUES ('day_weak', 'info', ${tx.json({ game, day, version: String(version), why })}, ${`${game} ${day}: ${why}`.slice(0, 1000)})`;

/** The days from today on, by game, that hold what was noted. `tables`: where the days of each game are stored. */
export async function readNotedWeak(tx: Db, today: string, tables: Readonly<Record<string, string>>): Promise<Array<{ game: string; day: string }>> {
  const rows = await tx<Array<{ game: string; versions: string[] }>>`
    SELECT data->>'game' AS game, array_agg(DISTINCT data->>'version') AS versions FROM harness.events
     WHERE type = 'day_weak' AND created_at > now() - interval '120 days' GROUP BY 1`;
  const out: Array<{ game: string; day: string }> = [];
  for (const { game, versions } of rows) {
    if (!Object.hasOwn(tables, game)) continue;
    // The table's name comes from the caller's fixed list of games.
    const days = await tx.unsafe<Array<{ day: string }>>(
      `SELECT day::text AS day FROM public.${tables[game]} WHERE day >= $1::date AND day < $2::date AND content_version::text = ANY($3::text[])`, [today, addDays(today, AHEAD_DAYS), versions]);
    out.push(...days.map((d) => ({ game, day: d.day })));
  }
  return out;
}

/** Pure: HQ's one line, or null when there is none. A day noted twice counts once. */
export function weakSaid(days: ReadonlyArray<{ game: string; day: string }>, today: string, nameOf: (game: string) => string): string | null {
  const until = addDays(today, AHEAD_DAYS);
  const each = new Map<string, Set<string>>();
  for (const { game, day } of days) if (day >= today && day < until) each.set(game, (each.get(game) ?? new Set()).add(day));
  if (!each.size) return null;
  const counted = [...each].map(([game, d]) => [nameOf(game), d.size] as const).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return `Weak days in the next ${AHEAD_DAYS} days: ${counted.reduce((n, [, c]) => n + c, 0)} (${counted.map(([name, n]) => `${name} ${n}`).join(', ')})`;
}
