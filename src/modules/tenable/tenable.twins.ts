import { setImmediate as yieldToGames } from 'node:timers/promises';
import type { TenableEntity } from './tenable.identify.js';

/** Names worked on between two pauses. A release holds tens of thousands: in one go they held a server up for 3 s. */
export const NAMES_AT_ONCE = 500;

/**
 * Two entities spelt apart in Latin can be written alike in another script: such a namesake is told apart in the
 * suggestions by its own (Latin) spelling. A release is also loaded while games run, so this pauses for them.
 */
export async function tellTwinsApart(rows: readonly TenableEntity[], latin: ReadonlyMap<string, TenableEntity>, keyOf: (name: string) => string): Promise<TenableEntity[]> {
  const keys: string[] = [];
  const holders = new Map<string, number>();
  for (const [at, row] of rows.entries()) {
    if (at % NAMES_AT_ONCE === NAMES_AT_ONCE - 1) await yieldToGames();
    const key = keyOf(row.name);
    keys.push(key);
    holders.set(key, (holders.get(key) ?? 0) + 1);
  }
  return rows.map((row, at) => {
    if (holders.get(keys[at]!)! < 2) return row;
    const own = latin.get(row.eid)!.name;
    return { ...row, qualifier: row.qualifier ? `${row.qualifier} · ${own}` : own };
  });
}
