import { sql } from '../../db/index.js';
import { addDays, releaseDay } from '../daily/daily.calendar.js';
import { countryDailySwitches } from '../daily/daily.countries.settings.js';
import type { Held } from './harness.days.facts.js';

// A country's day (daily_country_days) with a confirmed mistake in it. Nobody has to wait for a person: one that has opened is taken
// out, so whoever starts from now on gets the world's day and who has begun plays on; one that has not is deleted, and the
// filler of its game makes it anew in one of its next rounds. The database itself says whether a day has opened, by the same clock
// that keeps opened days as they are (daily_country_day_stays).

type Db = typeof sql;
export interface CountryDayKey { game: string; market: string; day: string }

/** One that has not opened: nobody saw it, so what it was made of may be used again. (An opened one the database does not let go.) */
export async function dropCountryDay(tx: Db, { game, market, day }: CountryDayKey): Promise<void> {
  const [gone] = await tx<Array<{ topic: string | null }>>`DELETE FROM daily_country_days WHERE game = ${game} AND market = ${market} AND day = ${day}::date RETURNING content->>'topicKey' AS topic`;
  // A country's list stands in the ledger without a day (harness.days.top10.countries.ts).
  if (game === 'tenable' && gone?.topic) await tx`DELETE FROM tenable_content_ledger WHERE side = 'day' AND day IS NULL AND topic_key = ${gone.topic}`;
}

/** In the transaction that found it out. Null: it is not there, or was taken out before. */
export async function takeOutCountryDay(tx: Db, { game, market, day }: CountryDayKey, why: string): Promise<'out' | 'again' | null> {
  const [row] = await tx<Array<{ opened: boolean }>>`
    SELECT day <= (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date AS opened FROM daily_country_days
     WHERE game = ${game} AND market = ${market} AND day = ${day}::date AND out_at IS NULL FOR UPDATE`;
  if (!row) return null;
  if (row.opened) await tx`UPDATE daily_country_days SET out_at = now() WHERE game = ${game} AND market = ${market} AND day = ${day}::date`;
  else await dropCountryDay(tx, { game, market, day });
  const what = row.opened ? 'was taken out: who starts it now gets the world\'s day' : 'is made anew before it opens';
  await tx`INSERT INTO harness.events (type, level, message) VALUES ('day_build', 'warn', ${`${game}, ${market.toUpperCase()}: the country's day of ${day} ${what}. ${why}`.slice(0, 1000)})`;
  return row.opened ? 'out' : 'again';
}

/** How a report names a part of a country's day: HQ's own days are `day:part`. */
export const countryItemId = ({ market, day }: Omit<CountryDayKey, 'game'>, part: number): string => `${day}:${market}:${part}`;
const COUNTRY_ITEM = /^(\d{4}-\d{2}-\d{2}):([a-z]{2,8}):(\d{1,2})$/;
/** Pure: null for an item of the world's day, or of no day. */
export function countryItemOf(shelf: string, itemId: string): { day: string; market: string; part: number } | null {
  const m = shelf === 'days' ? COUNTRY_ITEM.exec(itemId) : null;
  return m && { day: m[1]!, market: m[2]!, part: Number(m[3]) };
}

export interface HeldDays { days: number; wrong: number; stopped: boolean }
interface HeldGame {
  game: string; label: string;
  lock(tx: Db): Promise<void>;
  /** These days held against the facts of today; each goes by the name it is given here. */
  wrongNow(tx: Db, rows: ReadonlyArray<{ day: string; content: object }>): Promise<Held>;
  /** A day of this country has to be made anew. */
  again(market: string): void;
}
/**
 * Holds a game's countries' days against the facts of today: the coming ones, and the two that players can start now (today's, and
 * yesterday's without an account). A day with a mistake is taken out or made anew (takeOutCountryDay). When more than `most` are called
 * wrong at once, it is the facts that are wrong: then nothing changes. Null: nothing is switched on.
 */
export async function holdCountryDays(most: number, now: Date, g: HeldGame): Promise<HeldDays | null> {
  const { games, markets } = await countryDailySwitches.get();
  if (!games.has(g.game) || markets.size === 0) return null;
  const { rows, wrong } = await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '30s', true), set_config('idle_in_transaction_session_timeout', '60s', true)`;
    const stored = await tx<Array<{ market: string; day: string; version: string; content: object }>>`
      SELECT market, day::text AS day, content_version::text AS version, content FROM daily_country_days
       WHERE game = ${g.game} AND out_at IS NULL AND day >= ${addDays(releaseDay(now), -1)}::date ORDER BY day, market`;
    const held = stored.length ? await g.wrongNow(tx, stored.map((r) => ({ day: `${r.market} ${r.day}`, content: r.content }))) : { wrong: new Map<string, string[]>() };
    return { rows: stored, wrong: held.wrong };
  }) as { rows: Array<{ market: string; day: string; version: string }>; wrong: ReadonlyMap<string, string[]> };
  const bad = rows.filter((r) => wrong.has(`${r.market} ${r.day}`));
  if (bad.length > most) {
    await sql`INSERT INTO harness.events (type, level, message) VALUES ('day_build', 'warn', ${`${g.label}, countries: the facts call ${bad.length} days wrong at once, more than ${most}. None was changed: a person has to look at the facts first`})`;
    return { days: rows.length, wrong: bad.length, stopped: true };
  }
  if (bad.length > 0) {
    await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await g.lock(tx);
      const [store] = await tx`SELECT 1 FROM harness.policies WHERE key = ${`days.${g.game}.store`} AND value = 'true'::jsonb FOR SHARE`;
      if (!store) return;
      for (const { market, day, version } of bad) {
        // Made again since it was read: the next night looks at the new one.
        const [same] = await tx`SELECT 1 FROM daily_country_days WHERE game = ${g.game} AND market = ${market} AND day = ${day}::date AND content_version = ${version}::bigint FOR UPDATE`;
        if (same && (await takeOutCountryDay(tx, { game: g.game, market, day }, `${wrong.get(`${market} ${day}`)!.join('. ')}.`)) === 'again') g.again(market);
      }
    });
  }
  return { days: rows.length, wrong: bad.length, stopped: false };
}
