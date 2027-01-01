import type { Sql } from 'postgres';

// What whoever writes the world's days asks of the countries' (public.daily_country_days): a seed command, a maker, a repair. Without our own database
// connection, for scripts bring theirs.

/**
 * Reads the countries' days with `read`. Without the table no country ever had a day, and there is nothing to keep away from. When it is there and cannot be
 * read, nobody can say what the countries have used: then it stops, and nothing is written. Asked of the database every time, never from memory.
 */
export async function ofCountryDays<T>(tx: unknown, read: () => PromiseLike<readonly T[]>): Promise<readonly T[]> {
  const [table] = await (tx as Sql)<Array<{ there: boolean }>>`SELECT to_regclass('public.daily_country_days') IS NOT NULL AS there`;
  if (!table?.there) return [];
  try {
    return await read();
  } catch (cause) {
    throw new Error('The days of the countries cannot be read, so nobody can say what they have used already: nothing was written', { cause });
  }
}
