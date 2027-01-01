import { sql } from '../../db/index.js';

// A country's day (daily_country_days) with a confirmed mistake in it. Nobody has to wait for a person: one that has opened is taken
// out, so whoever starts from now on gets the world's day and who has begun plays on; one that has not is deleted, and the
// filler of its game makes it anew in one of its next rounds. The database itself says whether a day has opened, by the same clock
// that keeps opened days as they are (daily_country_day_stays).

type Db = typeof sql;
export interface CountryDayKey { game: string; market: string; day: string }

/**
 * Whether a day may no longer be changed or deleted: it has opened, or somebody has a run of it. Asked only while its row is held, and in a statement
 * of its own: a start holds the row until its run is written, and the clock of a transaction stands still from its first statement on.
 */
export async function hasOpened(tx: Db, { game, market, day }: CountryDayKey): Promise<boolean> {
  const [row] = await tx<Array<{ opened: boolean }>>`
    SELECT ${day}::date <= (clock_timestamp() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date
           OR EXISTS (SELECT 1 FROM ${tx(`${game.replaceAll('-', '_')}_runs`)} WHERE market = ${market} AND day = ${day}::date) AS opened`;
  return row!.opened;
}

/** In the transaction that found it out. Null: it is not there, or was taken out before. */
export async function takeOutCountryDay(tx: Db, { game, market, day }: CountryDayKey, why: string): Promise<'out' | 'again' | null> {
  const [held] = await tx`SELECT 1 FROM daily_country_days WHERE game = ${game} AND market = ${market} AND day = ${day}::date AND out_at IS NULL FOR UPDATE`;
  if (!held) return null;
  const opened = await hasOpened(tx, { game, market, day });
  if (opened) await tx`UPDATE daily_country_days SET out_at = now() WHERE game = ${game} AND market = ${market} AND day = ${day}::date`;
  else await tx`DELETE FROM daily_country_days WHERE game = ${game} AND market = ${market} AND day = ${day}::date`;
  const what = opened ? 'was taken out: who starts it now gets the world\'s day' : 'is made anew before it opens';
  await tx`INSERT INTO harness.events (type, level, message) VALUES ('day_build', 'warn', ${`${game}, ${market.toUpperCase()}: the country's day of ${day} ${what}. ${why}`.slice(0, 1000)})`;
  return opened ? 'out' : 'again';
}

/** How a report names a part of a country's day: HQ's own days are `day:part`. */
export const countryItemId = ({ market, day }: Omit<CountryDayKey, 'game'>, part: number): string => `${day}:${market}:${part}`;
const COUNTRY_ITEM = /^(\d{4}-\d{2}-\d{2}):([a-z]{2,8}):(\d{1,2})$/;
/** Pure: null for an item of the world's day, or of no day. */
export function countryItemOf(shelf: string, itemId: string): { day: string; market: string; part: number } | null {
  const m = shelf === 'days' ? COUNTRY_ITEM.exec(itemId) : null;
  return m && { day: m[1]!, market: m[2]!, part: Number(m[3]) };
}
