import { sql } from '../../db/index.js';
import { addDays, releaseDay } from '../daily/daily.calendar.js';
import { countryDailySwitches } from '../daily/daily.countries.settings.js';
import { TENABLE_CONTENT_LOCK } from '../tenable/tenable.seed.js';
import { WORDGAMES_CONTENT_LOCK } from '../wordgame-daily/wordgame-daily.seed.js';
import type { Held } from './harness.days.facts.js';
import { FOOTBALL_RACE_CONTENT_LOCK } from './harness.days.race.js';

// A country's day (daily_country_days) with a confirmed mistake in it. Nobody has to wait for a person: one that has opened is taken
// out, so whoever starts from now on gets the world's day and who has begun plays on; one that has not is deleted, and the
// filler of its game makes it anew in one of its next rounds. The database itself says whether a day has opened, by the same clock
// that keeps opened days as they are (daily_country_day_stays).

type Db = typeof sql;
/** What everybody holds who changes the days of a game, the world's or a country's: its makers, its seed commands, and whoever takes a day out. */
export const DAYS_LOCK: Readonly<Record<string, string>> = { 'grid-daily': 'harness.days.drawn.grid-daily', 'shared-player': WORDGAMES_CONTENT_LOCK, tenable: TENABLE_CONTENT_LOCK, 'football-race': FOOTBALL_RACE_CONTENT_LOCK };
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

/** One that has not opened (`hasOpened`, while its row is held): nobody saw it, so what it was made of may be used again. */
export async function dropCountryDay(tx: Db, { game, market, day }: CountryDayKey): Promise<void> {
  const [gone] = await tx<Array<{ topic: string | null }>>`DELETE FROM daily_country_days WHERE game = ${game} AND market = ${market} AND day = ${day}::date RETURNING content->>'topicKey' AS topic`;
  // A country's list stands in the ledger without a day (harness.days.top10.countries.ts).
  if (game === 'tenable' && gone?.topic) await tx`DELETE FROM tenable_content_ledger WHERE side = 'day' AND day IS NULL AND topic_key = ${gone.topic}`;
}

/** In the transaction that found it out. Null: it is not there, or was taken out before. */
export async function takeOutCountryDay(tx: Db, { game, market, day }: CountryDayKey, why: string): Promise<'out' | 'again' | null> {
  // Before the first row: whoever takes out several days, in whatever order, and a correction of the world's days never wait for each other.
  await tx`SELECT pg_advisory_xact_lock(hashtext(${DAYS_LOCK[game]!}))`;
  const [held] = await tx`SELECT 1 FROM daily_country_days WHERE game = ${game} AND market = ${market} AND day = ${day}::date AND out_at IS NULL FOR UPDATE`;
  if (!held) return null;
  const opened = await hasOpened(tx, { game, market, day });
  if (opened) await tx`UPDATE daily_country_days SET out_at = now() WHERE game = ${game} AND market = ${market} AND day = ${day}::date`;
  else await dropCountryDay(tx, { game, market, day });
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

export interface HeldGame {
  game: string; label: string;
  /** These days held against the facts of today; each goes by the name it is given here. */
  wrongNow(tx: Db, rows: ReadonlyArray<{ day: string; content: object }>): Promise<Held>;
  /** A day of this country has to be made anew. */
  again(market: string): void;
}
export interface FoundDays { days: number; wrong: Array<{ market: string; day: string; version: string; why: string }> }
/**
 * A game's countries' days held against the facts of today: the coming ones, and the two that players can start now (today's, and
 * yesterday's without an account). Only looks. Null: nothing is switched on.
 */
export async function lookAtCountryDays(g: HeldGame, now: Date = new Date()): Promise<FoundDays | null> {
  const { games, markets } = await countryDailySwitches.get();
  if (!games.has(g.game) || markets.size === 0) return null;
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '30s', true), set_config('idle_in_transaction_session_timeout', '60s', true)`;
    const stored = await tx<Array<{ market: string; day: string; version: string; content: object }>>`
      SELECT market, day::text AS day, content_version::text AS version, content FROM daily_country_days
       WHERE game = ${g.game} AND out_at IS NULL AND day >= ${addDays(releaseDay(now), -1)}::date ORDER BY day, market`;
    const nameOf = (r: { market: string; day: string }) => `${r.market} ${r.day}`;
    const { wrong } = stored.length ? await g.wrongNow(tx, stored.map((r) => ({ day: nameOf(r), content: r.content }))) : { wrong: new Map<string, string[]>() };
    return { days: stored.length, wrong: stored.flatMap(({ market, day, version }) => { const why = wrong.get(nameOf({ market, day })); return why ? [{ market, day, version, why: `${why.join('. ')}.` }] : []; }) };
  }) as Promise<FoundDays>;
}
/** Takes out what was found wrong, or has it made anew, if that is still allowed now. Returns how many. */
export async function correctCountryDays(g: HeldGame, { wrong }: FoundDays): Promise<number> {
  if (wrong.length === 0) return 0;
  const again = new Set<string>();
  const done = await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '30s', true)`;
    await tx`SELECT pg_advisory_xact_lock(hashtext(${DAYS_LOCK[g.game]!}))`;
    // Held to the end: once a switch reads "off" to somebody, nothing is changed after it.
    const on = await tx`SELECT 1 FROM harness.policies WHERE key IN ('hurt.auto', ${`days.${g.game}.store`}) AND value = 'true'::jsonb ORDER BY key FOR SHARE`;
    if (on.length < 2) return 0;
    let n = 0;
    for (const { market, day, version, why } of wrong) {
      // Made again since it was read: the next night looks at the new one.
      const [same] = await tx`SELECT 1 FROM daily_country_days WHERE game = ${g.game} AND market = ${market} AND day = ${day}::date AND content_version = ${version}::bigint FOR UPDATE`;
      const went = same ? await takeOutCountryDay(tx, { game: g.game, market, day }, why) : null;
      if (went) n += 1;
      if (went === 'again') again.add(market);
    }
    return n;
  }) as number;
  for (const market of again) g.again(market);
  return done;
}
