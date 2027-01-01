import { z } from 'zod';
import { AppError, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { countryDailySwitches } from './daily.countries.settings.js';
import { createDailyContentStore } from './daily.content.js';
import type { DailyPlayer, DailyScopes } from './daily.repo.js';

// A daily game with days of its own for some countries, behind the game's usual addresses. The country is chosen once,
// when the run starts, and written in the run; after that the run alone decides whose content it is judged by. A country
// is a code of public.markets, and WORLD the day everybody has who has none.
//
// While no country is switched on everything goes the world's way: no country's day is read and none is waited for. Only what
// the world's service does not know (the run of a day begun before the switch went off) is looked up then.

export const WORLD = '';
/** How the world's day is named to a client. */
export const WORLD_NAME = 'world';
export const COUNTRY_DAYS = 'daily_country_days';

/** Whose day a shared link opens: a code of public.markets, or 'world'. One that has no such day is as none. */
export const countrySchema = z.string().regex(/^[a-z]{2,8}$/).optional().catch(undefined);

/**
 * A country's repo of a game whose whole day is the country's: it was made as hard as the world's day of that date, so it is as good as taken out
 * once that one is another. Asked where the run is written, under the day's lock; who has begun goes on. `world`, `own`: what makes the two alike, as SQL of the world's row
 * `w` and the country's row `d`. Fixed text of the game, never input.
 */
export function whileAlike<Repo extends { takenOut?(tx: TransactionSql, day: string): Promise<boolean> }>(
  { game, market, worldDays, world, own }: { game: string; market: string; worldDays: string; world: string; own: string }, repo: Repo,
): Repo {
  return {
    ...repo,
    async takenOut(tx: TransactionSql, day: string) {
      if (await repo.takenOut!(tx, day)) return true;
      const q = tx as unknown as typeof sql;
      // Held like the country's: a correction of the world's day is before this start or after it.
      const alike = await q`SELECT 1 FROM ${q.unsafe(worldDays)} w JOIN ${q.unsafe(COUNTRY_DAYS)} d ON d.day = w.day AND d.game = ${game} AND d.market = ${market} WHERE w.day = ${day} AND ${q.unsafe(world)} = ${q.unsafe(own)} FOR SHARE OF w`;
      return alike.length === 0;
    },
  };
}

/** The part of the shared days table and of the game's runs that belongs to one country. */
export const countryScope = (game: string, market: string): DailyScopes => ({ runs: { market }, days: { game, market } });
/** The runs of the world's day in a table that also holds countries' runs. */
export const WORLD_SCOPE: DailyScopes = { runs: { market: WORLD } };

interface StoredDay { day: string; market: string; number: number; contentVersion: number; content: unknown; out: boolean }
/** `apart`: the dates on which a country's day and the world's, as this server knows the two, do not belong together. */
interface CountryDays<Day> { all: Map<string, Day>; open: Set<string>; apart: Set<string> }
export type CountryIndex<Day> = ReadonlyMap<string, CountryDays<Day>>;

export interface Chooser {
  player: DailyPlayer | null;
  day: string;
  /** The country the player belongs to. Asked only when some country is on. */
  home: () => string | null;
  /** The country a shared link names (WORLD_NAME: the world's day). */
  asked?: string;
  /** What is chosen is written in a run and holds for the whole day. */
  forRun?: true;
}

/** A country's day as it is played. `open`: somebody may start it; else only who has begun it goes on. */
export interface Composed<Day> { day: Day; open: boolean }

export interface CountryDailyConfig<Stored, World, Day, Service> {
  game: string;
  /** The game's run table; it has a `market` column. */
  runs: string;
  label: string;
  index: (row: { day: string; number: number; contentVersion: number; content: unknown }) => Stored | null;
  /** The world's days: a country has one of its own only beside the world's of the same date. */
  worldDays: () => Promise<ReadonlyMap<string, World>>;
  /** The next `worldDays` asks the database. For a game whose countries' days hang on the world's (`compose`). */
  worldStale?: () => void;
  /**
   * The country's day beside the world's of that date (undefined: there is none). Null: it cannot be played as the two are known here;
   * the countries' days are then read once more, for this server's copy may be older than its copy of the world's.
   */
  compose: (stored: Stored, world: World | undefined) => Composed<Day> | null;
  world: Service;
  service: (market: string, content: { get: () => Promise<ReadonlyMap<string, Day>>; stale: () => void }) => Service;
  /** Asked right before a run of a country's day is started, never from memory. False: the world's day. */
  mayBegin?: () => Promise<boolean>;
  /** The member knows this day's content from elsewhere: they get the world's day. */
  met?: (userId: string, day: Day) => Promise<boolean>;
  refreshMs: number;
}

const REMEMBERED_RUNS = 5_000;
const NEVER_FOR_MS = 5 * 60_000;
/** As long as anybody waits for a server's first look at the switches, or whether a country ever had a day. */
const FIRST_LOOK_MS = 300;
/** The day stands in the database in another version than this server knew; the copy is out of date from that moment on, and the next question reads it again. */
const changedMeanwhile = (error: unknown): boolean => error instanceof AppError && error.message === 'content_changed';
const notAvailable = () => new NotFoundError('Day not available');
const NONE: CountryIndex<never> = new Map();
const NOWHERE: ReadonlySet<string> = new Set();
const NO_DAYS: ReadonlyMap<string, never> = new Map<string, never>();

export function createCountryDaily<Stored, World, Day extends { contentVersion: number }, Service>(config: CountryDailyConfig<Stored, World, Day, Service>) {
  if (!/^[a-z][a-z0-9_]*$/.test(config.runs)) throw new Error(`Bad run table: ${config.runs}`);

  /** Until when it is known that no country ever had a day (`everHad`); and that one had. */
  let never = 0;
  let had = false;
  let looking: Promise<boolean> | null = null;
  /** The countries that are on for this game, as this server knows it. */
  const marketsOn = (): ReadonlySet<string> => {
    const { games, markets } = countryDailySwitches.known();
    if (!games.has(config.game)) return NOWHERE;
    // From now on somebody may have a run of one, also when it is switched off again.
    if (markets.size > 0) had = true;
    return markets;
  };
  const on = (): boolean => marketsOn().size > 0;

  // One store for every country. Its key is country and day together, for its rows are one list.
  const store = createDailyContentStore<StoredDay, { market: string; date: string; out: boolean; day: Stored }>({
    async fingerprint() {
      const [row] = await sql<Array<{ fingerprint: string }>>`
        SELECT concat_ws(':', count(*), extract(epoch FROM max(updated_at)), sum(content_version)) AS fingerprint FROM daily_country_days WHERE game = ${config.game}`;
      return row?.fingerprint ?? '';
    },
    async load() {
      const rows = await sql<Array<Omit<StoredDay, 'day' | 'contentVersion'> & { date: string; contentVersion: string }>>`
        SELECT market, day::text AS date, number, content_version AS "contentVersion", content, out_at IS NOT NULL AS out
          FROM daily_country_days WHERE game = ${config.game} AND NOT jsonb_exists(content, 'reserved') ORDER BY market, day`;
      return rows.map(({ date, ...row }) => ({ ...row, day: `${row.market}|${date}`, contentVersion: Number(row.contentVersion) }));
    },
  }, (row) => {
    const date = row.day.slice(row.market.length + 1);
    const day = config.index({ day: date, number: row.number, contentVersion: row.contentVersion, content: row.content });
    return day && { market: row.market, date, out: row.out, day };
  }, { refreshMs: config.refreshMs, now: () => Date.now(), log: logger, label: config.label });

  /** The next question reads both copies again, for either of the two can be the older one. */
  const reread = (): void => { store.invalidate(); config.worldStale?.(); };

  let sorted: { from: unknown; beside: unknown; index: CountryIndex<Day> } | null = null;
  /** The days by country. What a run needs, so days that were taken out are in it. */
  async function strictIndex(again = false): Promise<CountryIndex<Day>> {
    const [rows, world] = await Promise.all([store.get(), config.worldDays()]);
    if (sorted?.from === rows && sorted.beside === world) return sorted.index;
    const index = new Map<string, CountryDays<Day>>();
    for (const { market, date, out, day } of rows.values()) {
      const made = config.compose(day, world.get(date));
      if (!made && !again) { store.invalidate(); return strictIndex(true); }
      let own = index.get(market);
      if (!own) index.set(market, own = { all: new Map(), open: new Set(), apart: new Set() });
      if (made) own.all.set(date, made.day);
      if (out || !world.has(date)) continue;
      (made?.open ? own.open : own.apart).add(date);
    }
    sorted = { from: rows, beside: world, index };
    return index;
  }
  /** The world's daily never fails with this: unreadable country days are no country days. */
  const index = (): Promise<CountryIndex<Day>> => strictIndex().catch((error: unknown) => {
    logger.warn({ err: error, game: config.game }, 'Country days could not be read; the world has one day');
    return NONE;
  });

  const services = new Map<string, Service>();
  function of(market: string): Service {
    if (market === WORLD) return config.world;
    let service = services.get(market);
    if (!service) {
      services.set(market, service = config.service(market, {
        get: async () => (await strictIndex()).get(market)?.all ?? NO_DAYS,
        stale: reread,
      }));
    }
    return service;
  }

  /** Nobody waits longer than this for what hangs on the countries; ordinary players come by here too. */
  const within = <T>(ask: Promise<T>, otherwise: T): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([ask, new Promise<T>((done) => { timer = setTimeout(() => done(otherwise), FIRST_LOOK_MS); timer.unref(); })]).finally(() => clearTimeout(timer));
  };
  /** Whether a country ever had a day of this game here. Until then nobody can have a run of one, and nothing is looked up. */
  async function everHad(): Promise<boolean> {
    if (on() || had) return true;
    // The switches are in every server's memory: while the game has none, this costs nobody a question to the database. Not read yet: as if it had none.
    const switched = countryDailySwitches.ever(config.game) ?? await within(countryDailySwitches.get().then(() => countryDailySwitches.ever(config.game)), null);
    if (!switched) return false;
    if (never > Date.now()) return false;
    // One look for everybody who asks. Unreadable: then it is not known, and what hangs on it is looked up.
    looking ??= sql<Array<{ yes: boolean }>>`SELECT EXISTS (SELECT 1 FROM daily_country_days WHERE game = ${config.game}) AS yes`.then(([row]) => {
      had = row!.yes;
      if (!had) never = Date.now() + NEVER_FOR_MS;
      return had;
    }).catch(() => { never = 0; return true; }).finally(() => { looking = null; });
    // It was no a moment ago: nobody waits for the next look. And for the first one not long: then it is not known, and their own run is looked for.
    return never > 0 ? false : within(looking, true);
  }

  /** A run's country never changes, so it is read once. */
  const known = new Map<string, string>();
  function remember(runId: string, market: string): void {
    if (known.size >= REMEMBERED_RUNS) known.delete(known.keys().next().value!);
    known.set(runId, market);
  }

  async function marketOf(runId: string): Promise<string> {
    const seen = known.get(runId);
    if (seen !== undefined) return seen;
    const [row] = await sql<Array<{ market: string }>>`SELECT market FROM ${sql.unsafe(config.runs)} WHERE id = ${runId}`;
    if (row) remember(runId, row.market);
    return row?.market ?? WORLD;
  }

  /** Whose day the player has begun, null when none. */
  async function begun(player: DailyPlayer, day: string): Promise<string | null> {
    const [row] = await sql<Array<{ market: string }>>`
      SELECT market FROM ${sql.unsafe(config.runs)}
       WHERE ${player.kind === 'member' ? sql`user_id = ${player.userId}` : sql`guest_id = ${player.guestId}`} AND day = ${day}`;
    return row?.market ?? null;
  }

  /**
   * Whose day a player gets: what they have begun, else the one a link names, else their country's, else the world's.
   * `looked`: who they are or where they are from was asked for it. Said here, once: the switches can change a moment later.
   * `begun`: it is a run they have. `version`: of the country's day it was decided on.
   */
  async function decide(who: Chooser): Promise<{ market: string; looked: boolean; begun: boolean; version?: number }> {
    const markets = marketsOn();
    if (markets.size === 0) return { market: WORLD, looked: false, begun: false };
    const has = who.player && await begun(who.player, who.day);
    return has !== null ? { market: has, looked: true, begun: true } : { ...await among(markets, who), looked: true, begun: false };
  }
  async function among(markets: ReadonlySet<string>, { player, day, home: homeOf, asked, forRun }: Chooser): Promise<{ market: string; version?: number }> {
    if (asked === WORLD_NAME) return { market: WORLD };
    const home = homeOf();
    let days = await index();
    // One of the two copies can be older than the other. Nobody gets the world's day for a whole day because of that: both are read again first.
    if (forRun && [asked, home].some((m) => m && markets.has(m) && days.get(m)?.apart.has(day))) {
      reread();
      days = await index();
    }
    const open = (market: string | null | undefined): market is string => !!market && markets.has(market) && days.get(market)?.open.has(day) === true;
    const market = open(asked) ? asked : open(home) ? home : null;
    if (!market) return { market: WORLD };
    const own = days.get(market)!.all.get(day)!;
    const met = player?.kind === 'member' && config.met ? await config.met(player.userId, own) : false;
    return met ? { market: WORLD } : { market, version: own.contentVersion };
  }

  return {
    on,
    of,
    decide,
    choose: async (who: Chooser): Promise<string> => (await decide(who)).market,
    begun,
    everHad,
    /** Unreadable: no. */
    mayBegin: async (): Promise<boolean> => !config.mayBegin || config.mayBegin().catch((error: unknown) => {
      logger.warn({ err: error, game: config.game }, 'Whether a country day may be started could not be read; the world\'s day');
      return false;
    }),
    remember,
    /** A move of a run, on the day it was started on. */
    async byRun<T>(runId: string, play: (service: Service, market: string) => Promise<T>): Promise<T> {
      // A country's day made anew just before it opened, begun on a server that knew: nothing of the move was written, so it is asked once more here.
      const ask = (market: string) => play(of(market), market).catch((error: unknown) => {
        if (market === WORLD || !changedMeanwhile(error)) throw error;
        return play(of(market), market);
      });
      const seen = known.get(runId);
      if (seen !== undefined) return ask(seen);
      if (on()) return ask(await marketOf(runId));
      try {
        return await play(config.world, WORLD);
      } catch (error) {
        const market = await marketOf(runId);
        if (market === WORLD) throw error;
        return ask(market);
      }
    },
    /**
     * The country a client names; it may be switched off since. Hangs on nobody's place or person. One without that day, or
     * whose days cannot be read, is "not available": never the world's day under a country's address, where it could be kept for all.
     */
    async named(asked: string | undefined, day: string): Promise<string | null> {
      if (asked === undefined) return null;
      if (asked === WORLD_NAME) return WORLD;
      if (!(await everHad())) throw notAvailable();
      const days = await strictIndex().catch((error: unknown) => {
        logger.warn({ err: error, game: config.game }, 'A country day somebody asked for could not be read');
        throw notAvailable();
      });
      if (!days.get(asked)?.all.has(day)) throw notAvailable();
      return asked;
    },
    /** One country's day of a date, also one that can no longer be started. */
    async day(market: string, date: string): Promise<Day | undefined> { return (await index()).get(market)?.all.get(date); },
    /** The days countries that are on can start, for these dates. */
    async open(dates: readonly string[]): Promise<Day[]> {
      const markets = marketsOn();
      if (markets.size === 0) return [];
      return [...await index()].flatMap(([market, own]) => (markets.has(market) ? dates.filter((d) => own.open.has(d)).map((d) => own.all.get(d)!) : []));
    },
    refresh: reread,
    /** The countries with a run whose clock is open: what a sweep looks after. Read from the runs, whatever is switched on and whoever started them. */
    async swept(): Promise<string[]> {
      if (!(await everHad())) return [];
      return (await sql<Array<{ market: string }>>`
        SELECT DISTINCT market FROM ${sql.unsafe(config.runs)} WHERE NOT done AND state->>'open' = 'true' AND market <> ${WORLD}`).map((r) => r.market);
    },
  };
}

/** What the front needs of the countries' days, whatever they are made of. */
type CountryDaily<Service> = Pick<ReturnType<typeof createCountryDaily<unknown, unknown, { contentVersion: number }, Service>>, 'on' | 'of' | 'choose' | 'decide' | 'begun' | 'everHad' | 'mayBegin' | 'remember' | 'named' | 'refresh'>;

/** What a player asks of any daily, whichever it is. */
interface DailyFace<Run, Table> {
  current(player: DailyPlayer, day: string | undefined): Promise<Run | { run: null }>;
  boards(): Promise<{ days: Record<string, number> }>;
  leaderboard(day: string | undefined, userId: string | null): Promise<Table>;
}
/** `country`: whose board it is, for the link a player shares and for the table. Missing while no country is on, as before there were any. */
export type WithCountry<T> = T & { country?: string };
/** A country's table with fewer people than this is shown as "you and N others", not as an almost empty table. */
export const TABLE_FROM = 10;

/** The usual addresses of a daily that has countries' days: the same for every such game. */
export function countryFront<Run extends { run: { id: string } }, Table extends { players: number }, Service extends DailyFace<Run, Table>>(
  days: CountryDaily<Service>,
  game: { world: Service; start: (service: Service, day: string, player: DailyPlayer, contentVersion: number | undefined, locale: string | undefined) => Promise<Run>; today: () => string; boardDay: () => string },
) {
  const named = <T extends object>(response: T, market: string): WithCountry<T> => (market === WORLD && !days.on() ? response : { ...response, country: market || WORLD_NAME });
  return {
    named,
    async start(player: DailyPlayer, { day, contentVersion, country, locale }: { day: string; contentVersion?: number; country?: string; locale?: string }, home: () => string | null): Promise<WithCountry<Run>> {
      // The list of days a client has seen is the world's, so that is the version it can name. Any other one is of what it has on screen.
      const ownVersion = async () => (contentVersion !== undefined && (await game.world.boards()).days[day] !== contentVersion ? contentVersion : undefined);
      // The very day that was looked at, also when this server reads another one in between: then it is decided again.
      const once = async ({ market, version }: { market: string; version?: number }) => {
        const run = await game.start(days.of(market), day, player, market === WORLD ? contentVersion : await ownVersion() ?? version, locale);
        if (market !== WORLD || days.on()) days.remember(run.run.id, market);
        return named(run, market);
      };
      /** A country's day made anew a moment ago: a player who names no version of their own has not seen the old one, and gets the new one of the same country. */
      const madeAnew = async (market: string, error: unknown) => market !== WORLD && changedMeanwhile(error) && (await ownVersion()) === undefined;
      const go = (to: { market: string; version?: number }) => once(to).catch(async (error: unknown) => {
        if (!(await madeAnew(to.market, error))) throw error;
        // It is another board now, and a member may have met this one online: asked again like the first time.
        return once(await days.decide({ player, day, home, asked: country, forRun: true }));
      });
      const chosen = await days.decide({ player, day, home, asked: country, forRun: true });
      const market = chosen.market === WORLD || chosen.begun || await days.mayBegin() ? chosen.market : WORLD;
      try {
        return await go({ market, version: market === chosen.market ? chosen.version : undefined });
      } catch (error) {
        // Begun on another board: in another tab at the same moment, or before the switch went off. That one is the run.
        const begun = await days.begun(player, day);
        if (begun !== null && begun !== market) return go({ market: begun });
        if (begun !== null || market === WORLD) throw error;
        // Taken out or changed a moment ago: this server did not know it yet, and the next request will.
        days.refresh();
        if (!(error instanceof NotFoundError) && !(await madeAnew(market, error))) throw error;
        // The world's day can have been changed in the same moment; its service reads it again when it notices.
        return go({ market: WORLD }).catch(() => go({ market: WORLD }));
      }
    },
    async current(player: DailyPlayer, day: string | undefined): Promise<WithCountry<Run> | { run: null }> {
      const world = days.on() ? null : await game.world.current(player, day);
      if (world && (world.run || !(await days.everHad()))) return world;
      const market = (await days.begun(player, day ?? game.today())) ?? WORLD;
      let current = world && market === WORLD ? world : await days.of(market).current(player, day);
      // They have a run there, and this server does not know its day as it is: it is read again.
      if (!current.run && market !== WORLD) { days.refresh(); current = await days.of(market).current(player, day); }
      return current.run ? named(current, market) : current;
    },
    /** Every day has the world's board, so its list is the list of days. */
    boards: () => game.world.boards(),
    /** Whose service a player's own run of a day is asked of. */
    ofPlayer: async (player: DailyPlayer, day: string): Promise<Service> => days.of((await days.begun(player, day)) ?? WORLD),
    /** The same for a report, a favour from the player: when it cannot be read, the report is dropped and never the request. */
    reportTo: (player: DailyPlayer, day: string): Promise<Service | null> => days.begun(player, day).then((market) => days.of(market ?? WORLD), (error: unknown) => {
      logger.warn({ err: error, day }, 'Whose day a report was about could not be read');
      return null;
    }),
    /** Whose closed day a client asks for. (NotFoundError: see `named`.) */
    ofNamed: async (country: string | undefined, day: string): Promise<Service> => days.of((await days.named(country, day)) ?? WORLD),
    /**
     * The table of the board the player has: the one a link names, else the one they began or would get. `everybody`: it hangs on
     * the address of the request alone, on nobody's place or person, so one answer can be kept for all.
     */
    async leaderboard(day: string | undefined, userId: string | null, { home, country }: { home: () => string | null; country?: string }): Promise<{ table: WithCountry<Table> & { small?: boolean }; everybody: boolean }> {
      const on = day ?? game.boardDay();
      const asked = await days.named(country, on);
      const player: DailyPlayer | null = userId ? { kind: 'member', userId } : null;
      // Switched off since they began: their table is still that of their run.
      const left = asked === null && player && !days.on() && await days.everHad() ? await days.begun(player, on) : null;
      const { market, looked } = asked !== null ? { market: asked, looked: false } : left ? { market: left, looked: true } : await days.decide({ player, day: on, home });
      const table = named(await days.of(market).leaderboard(market === WORLD ? day : on, userId), market);
      return { table: table.country === undefined ? table : { ...table, small: market !== WORLD && table.players < TABLE_FROM }, everybody: !looked };
    },
    /** The country's day somebody from there would get if they started now: today's as a member, and without an account the one that has just closed. */
    async own(userId: string | null, home: string | null, yesterday: string) {
      const day = userId ? game.today() : yesterday;
      return home !== null && (await days.choose({ player: userId ? { kind: 'member', userId } : null, day, home: () => home })) === home && await days.mayBegin() ? { market: home, day } : null;
    },
  };
}
