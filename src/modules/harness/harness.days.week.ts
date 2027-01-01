import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { addDays, releaseDay } from '../daily/daily.calendar.js';
import { countryDailySwitches, switchesOf } from '../daily/daily.countries.settings.js';
import type { DayMaker, JudgedItem, MadeDay } from './harness.days.facts.js';
import { abandon, handToJudge, nextStep, turnedDown, type NextStep } from './harness.days.judge.js';
import { DAYS_LOCK, dropCountryDay, hasOpened, type HeldGame } from './harness.days.out.js';
import { PLACES } from './harness.wishes.days.js';

// A daily whose whole day is a country's own once a week (Top 10, Horserace): the world's on the other six. A country's day stands only beside a
// published day of the world and has its level, because a season cup adds both up. Where nothing good is left there is none, and the
// country has the world's day. Days are made under the game's own lock and judged as the world's are, one reading for a country.

type Db = typeof sql;
export interface WorldBeside { day: string; /** What a country's day of that date has to match. */ level: string }

export interface WeekGame {
  game: string;
  /** Its maker of the world's days: the label, the calendar and what the judge reads. */
  maker: Pick<DayMaker, 'label' | 'ahead' | 'calendar'> & Partial<DayMaker>;
  /** 0 is Sunday. */
  weekday: number;
  /** Nobody reads the days of this game: a program made them out of numbers. */
  judged: boolean;
  /** The countries it can be made for. */
  markets: readonly string[];
  /** The world's published days in between, with their level. */
  world(tx: Db, from: string, to: string): Promise<WorldBeside[]>;
  /** Pure: whether a stored day still has the level of the world's. */
  fits(row: { content: object; contentVersion: number }, world: WorldBeside): boolean;
  /** Days for these dates, nearest first; fewer when nothing good is left. Long work: no transaction is open. */
  rows(market: string, days: readonly WorldBeside[], more: { today: string; avoid: ReadonlySet<string>; kept: NonNullable<NextStep['make']>['kept'] }): Promise<MadeDay[]>;
  /** Whether the country has enough for days of its own at all. Asked before they are made, and again in the transaction that stores them. `ahead`: how many of its days are stored already. */
  enough?(db: Db, market: string, ahead: number): Promise<boolean>;
  /** The days that may not be stored any more, read under the lock. */
  spoilt?(tx: Db, rows: readonly MadeDay[]): Promise<ReadonlySet<string>>;
  /** What else is written with a day. */
  stored?(tx: Db, market: string, row: MadeDay): Promise<void>;
}

const SCHEDULE = 'schedule';
/** Pure. */
export const isWeekday = (day: string, weekday: number): boolean => new Date(`${day}T00:00:00Z`).getUTCDay() === weekday;
export const weekReadingOf = (game: string, market: string): string => `${game}:${market}`;

export function createWeekFiller(g: WeekGame) {
  const labelOf = (market: string) => `${g.maker.label}, ${market.toUpperCase()}`;
  const event = (tx: Db, message: string) => tx`INSERT INTO harness.events (type, level, message) VALUES ('day_build', 'info', ${message.slice(0, 1000)})`;
  /** What the Day Judge's steps ask of a maker. */
  const judgeOf = (market: string): DayMaker => ({ ...(g.maker as DayMaker), label: labelOf(market), ...(g.spoilt && { spoilt: g.spoilt }) });
  const keys = { store: `days.${g.game}.store`, judge: `days.${g.game}.judge`, ahead: `days.${g.game}.ahead` };

  async function lock(tx: Db): Promise<void> {
    await tx`SET LOCAL lock_timeout = '5s'`;
    await tx`SET LOCAL statement_timeout = '30s'`;
    await tx`SELECT pg_advisory_xact_lock(hashtext(${DAYS_LOCK[g.game]!}))`;
  }
  /** What HQ and the owner have switched on, held to the end of the transaction. Null: this country has no days of its own. */
  async function allowed(tx: Db, market: string): Promise<{ judge: boolean; ahead: number } | null> {
    const rows = await tx<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key LIKE 'local-content.%' OR key = ANY(${Object.values(keys)}::text[]) ORDER BY key FOR SHARE`;
    const value = (key: string) => rows.find((r) => r.key === key)?.value;
    const { games, markets } = switchesOf(rows);
    if (value(keys.store) !== true || !games.has(g.game) || !markets.has(market)) return null;
    const ahead = value(keys.ahead);
    return { judge: g.judged && value(keys.judge) !== false, ahead: typeof ahead === 'number' && ahead >= 0 ? Math.min(90, Math.trunc(ahead)) : g.maker.ahead };
  }

  /** The dates that need a day, and how many are there. One whose world's day has another level by now is dropped and made anew. */
  async function look(tx: Db, market: string, since: string, ahead: number): Promise<{ missing: WorldBeside[]; ahead: number }> {
    // Read after the lock, which can have been waited for past midnight: a day that has begun gets none any more.
    const [clock] = await tx<Array<{ day: string }>>`SELECT (clock_timestamp() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date::text AS day`;
    const today = clock!.day > since ? clock!.day : since;
    const world = (await g.world(tx, addDays(today, 1), addDays(today, ahead))).filter((w) => isWeekday(w.day, g.weekday));
    const stored = await tx<Array<{ day: string; content: object; contentVersion: number; out: boolean }>>`
      SELECT day::text AS day, content, content_version::float8 AS "contentVersion", out_at IS NOT NULL AS out FROM daily_country_days WHERE game = ${g.game} AND market = ${market} AND day > ${today}::date FOR UPDATE`;
    const missing: WorldBeside[] = [];
    let there = 0;
    for (const w of world) {
      const row = stored.find((s) => s.day === w.day);
      if (row?.out) continue;
      if (row && g.fits(row, w)) { there += 1; continue; }
      const key = { game: g.game, market, day: w.day };
      // Its row is held: who began it at midnight, while this was under way, keeps it.
      if (row && await hasOpened(tx, key)) continue;
      if (row) await dropCountryDay(tx, key);
      missing.push(w);
    }
    return { missing, ahead: there };
  }

  async function put(tx: Db, market: string, rows: readonly MadeDay[], { missing: world, ahead }: { missing: readonly WorldBeside[]; ahead: number }, by: string): Promise<string[]> {
    const added: string[] = [];
    // Counted again: something can have been used up or called bad while these were made and read.
    if (rows.length > 0 && g.enough && !(await g.enough(tx, market, ahead))) return added;
    for (const r of rows) {
      const beside = world.find((w) => w.day === r.day);
      if (!beside || !g.fits(r, beside)) continue;
      const [ok] = await tx`
        INSERT INTO daily_country_days (game, market, day, number, content_version, content)
        SELECT ${g.game}, ${market}, ${r.day}::date, ${r.number}, ${r.contentVersion}, ${tx.json(r.content as never)} WHERE ${r.day}::date > (clock_timestamp() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date
        ON CONFLICT DO NOTHING RETURNING 1`;
      if (!ok) continue;
      await g.stored?.(tx, market, r);
      added.push(r.day);
    }
    if (added.length) await event(tx, `${labelOf(market)}: ${added.length} day${added.length === 1 ? '' : 's'} of the country (${added.join(', ')}), asked by ${by}`);
    return added;
  }

  /** Until when the schedule leaves a country alone: every try reads a lot. */
  const restsUntil = new Map<string, number>();

  async function build(market: string, by: string, now: Date): Promise<string[]> {
    const reading = weekReadingOf(g.game, market);
    const today = releaseDay(now);
    const plan = await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await lock(tx);
      const on = await allowed(tx, market);
      if (!on) { if (g.judged) await abandon(tx, reading); return { added: [] as string[], make: null }; }
      const { missing, ahead } = await look(tx, market, today, on.ahead);
      if (missing.length === 0) return { added: [], make: null };
      // What was turned down for the world's days is no better in a country's.
      const avoid = async (more: Iterable<string> = []) => new Set([...more, ...(g.judged ? await turnedDown(tx, g.game, g.maker as DayMaker) : [])]);
      if (!on.judge) return { added: [], make: { days: missing, avoid: await avoid(), kept: new Map(), seen: '', ahead } };
      const next = await nextStep(tx, reading, judgeOf(market), missing.map((w) => w.day), today, { put: (rows) => put(tx, market, rows, { missing, ahead }, by) });
      const make = next.make && { ...next.make, avoid: await avoid(next.make.avoid), days: missing.filter((w) => next.make!.days.includes(w.day)), ahead };
      return { added: next.store.map((r) => r.day), make };
    }) as { added: string[]; make: (Omit<NonNullable<NextStep['make']>, 'days'> & { days: WorldBeside[]; ahead: number }) | null };
    if (!plan.make || (by === SCHEDULE && now.getTime() < (restsUntil.get(market) ?? 0))) return plan.added;

    const { make } = plan;
    const rows = g.enough && !(await g.enough(sql, market, make.ahead)) ? [] : await g.rows(market, make.days, { today, avoid: make.avoid, kept: make.kept });
    if (rows.length < make.days.length) restsUntil.set(market, Date.parse(`${addDays(today, 1)}T03:00:00Z`));
    if (rows.length === 0) return plan.added;
    const items: JudgedItem[][] = g.judged ? await g.maker.items!(sql, rows) : [];
    const more = await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await lock(tx);
      const on = await allowed(tx, market);
      if (!on) return [];
      const { missing, ahead } = await look(tx, market, today, on.ahead);
      // Somebody made some of them meanwhile: the next round goes on from there.
      if (rows.some((r) => !missing.some((w) => w.day === r.day))) return [];
      const spoilt = await g.spoilt?.(tx, rows);
      const good = rows.map((row, i) => ({ row, items: items[i] ?? [] })).filter(({ row }) => !spoilt?.has(row.day));
      if (good.length === 0) return [];
      const ready = on.judge ? await handToJudge(tx, reading, today, good.map((x) => x.row), good.map((x) => x.items), make, { input: { game: g.game, market } }) : good.map((x) => x.row);
      return put(tx, market, ready, { missing, ahead }, by);
    }) as string[];
    return [...plan.added, ...more];
  }

  /** Switched off, and nothing was left with the judge: not even that is looked up again. */
  let nothingOpen = false;
  return {
    /** Adds the missing days of every country that is on. Returns the days each got. A day that has opened is never changed. */
    async build(by: string, now: Date = new Date()): Promise<Record<string, string[]>> {
      const { games, markets } = await countryDailySwitches.get();
      const on = games.has(g.game) ? g.markets.filter((m) => PLACES[m] && markets.has(m)) : [];
      if (on.length === 0 && nothingOpen) return {};
      // What a country still had with the judge when it was switched off must not appear when it is on again.
      const open = g.judged ? await sql<Array<{ game: string }>>`SELECT game FROM harness.day_readings WHERE status = 'reading' AND starts_with(game, ${weekReadingOf(g.game, '')})` : [];
      nothingOpen = on.length === 0 && open.length === 0;
      const got: Record<string, string[]> = {};
      for (const market of new Set([...on, ...open.map((o) => o.game.slice(weekReadingOf(g.game, '').length))])) {
        const days = await build(market, by, now).catch((err: unknown) => { logger.error({ err, market, game: g.game }, 'Days of a country could not be made'); return []; });
        if (days.length) got[market] = days;
      }
      return got;
    },
    /** As the nightly look asks for them (harness.days.hurt.ts): a day the facts of today call wrong is taken out or made anew. */
    held: {
      game: g.game, label: `${g.maker.label}, countries`, wrongNow: (tx, rows) => g.maker.wrongNow!(tx, rows, releaseDay(new Date())),
      again: (market) => { restsUntil.delete(market); },
    } satisfies HeldGame,
    forgetRests: () => { restsUntil.clear(); nothingOpen = false; },
  };
}
