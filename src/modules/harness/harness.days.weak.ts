import type { TransactionSql } from 'postgres';
import { logger } from '../../core/logger.js';
import { besideTx } from '../../db/beside.js';
import type { sql } from '../../db/index.js';
import { addDays } from '../buscaminas/buscaminas.days.js';

// A weak day: its maker found nothing that met its own bar, lowered it and stored what it had. Nothing of the day itself says so,
// so it is noted as an event. The count is of stored days: one made anew since has another version and drops out.

type Db = typeof sql;
export const WEAK_LINE = 'days.weak.line';
export const AHEAD_DAYS = 30;

/** In a savepoint of the transaction that stores the day: a note that fails is warned of and never takes the day with it. */
export const noteWeak = (tx: Db, game: string, day: string, version: string | number, why: string): Promise<void> =>
  besideTx(tx as unknown as TransactionSql, async (sp) => {
    await (sp as unknown as Db)`INSERT INTO harness.weak_days (game, day, version, why) VALUES (${game}, ${day}::date, ${String(version)}, ${why.slice(0, 500)})
      ON CONFLICT (game, day) DO UPDATE SET version = EXCLUDED.version, why = EXCLUDED.why, noted_at = now()`;
  }, (err) => { logger.warn({ err, game, day }, 'A weak day was not noted'); });

/** The stored days from today on that are still as they were noted. `tables`: where the days of each game are stored. */
export async function readNotedWeak(tx: Db, today: string, tables: Readonly<Record<string, string>>): Promise<Array<{ game: string; day: string }>> {
  const out: Array<{ game: string; day: string }> = [];
  const noted = await tx<Array<{ game: string }>>`SELECT DISTINCT game FROM harness.weak_days WHERE day >= ${today}::date`;
  for (const { game } of noted) {
    if (!Object.hasOwn(tables, game)) continue;
    // The table's name comes from the caller's fixed list of games. A board only reserved is not a day yet.
    const reserved = game === 'grid-daily' ? `AND NOT jsonb_exists(d.board, 'reserved')` : '';
    const days = await tx.unsafe<Array<{ day: string }>>(
      `SELECT d.day::text AS day FROM harness.weak_days w JOIN public.${tables[game]} d ON d.day = w.day AND d.content_version::text = w.version
        WHERE w.game = $1 AND w.day >= $2::date AND w.day < $3::date ${reserved}`, [game, today, addDays(today, AHEAD_DAYS)]);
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
