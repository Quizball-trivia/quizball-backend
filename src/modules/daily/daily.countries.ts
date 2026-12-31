import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { countryDailySwitches } from './daily.countries.settings.js';
import { createDailyContentStore } from './daily.content.js';
import type { DailyPlayer, DailyScopes } from './daily.repo.js';

// A daily game with days of its own for some countries, behind the game's usual addresses. The country is chosen once,
// when the run starts, and written in the run; after that the run alone decides whose content it is judged by. A country
// is a code of public.markets, and WORLD the day everybody has who has none.

export const WORLD = '';
/** How the world's day is named to a client. */
export const WORLD_NAME = 'world';
export const COUNTRY_DAYS = 'daily_country_days';

/** The part of the shared days table and of the game's runs that belongs to one country. */
export const countryScope = (game: string, market: string): DailyScopes => ({ runs: { market }, days: { game, market } });
/** The runs of the world's day in a table that also holds countries' runs. */
export const WORLD_SCOPE: DailyScopes = { runs: { market: WORLD } };

interface StoredDay { day: string; market: string; number: number; contentVersion: number; content: unknown; out: boolean }
interface CountryDays<Day> { all: Map<string, Day>; open: Set<string> }
export type CountryIndex<Day> = ReadonlyMap<string, CountryDays<Day>>;

export interface Chooser {
  player: DailyPlayer | null;
  day: string;
  /** The country the player belongs to. */
  home: string | null;
  /** The country a shared link names (WORLD_NAME: the world's day). */
  asked?: string;
}

export interface CountryDailyConfig<Day, Service> {
  game: string;
  /** The game's run table; it has a `market` column. */
  runs: string;
  label: string;
  index: (row: { day: string; number: number; contentVersion: number; content: unknown }) => Day | null;
  world: Service;
  service: (market: string, content: { get: () => Promise<ReadonlyMap<string, Day>>; stale: () => void }) => Service;
  /** The member knows this day's content from elsewhere: they get the world's day. */
  met?: (userId: string, day: Day) => Promise<boolean>;
  refreshMs: number;
}

const REMEMBERED_RUNS = 5_000;
const NONE: CountryIndex<never> = new Map();

export function createCountryDaily<Day, Service>(config: CountryDailyConfig<Day, Service>) {
  if (!/^[a-z][a-z0-9_]*$/.test(config.runs)) throw new Error(`Bad run table: ${config.runs}`);

  // One store for every country. Its key is country and day together, for its rows are one list.
  const store = createDailyContentStore<StoredDay, { market: string; date: string; out: boolean; day: Day }>({
    async fingerprint() {
      const [row] = await sql<Array<{ fingerprint: string }>>`
        SELECT concat_ws(':', count(*), extract(epoch FROM max(updated_at)), sum(content_version)) AS fingerprint FROM daily_country_days WHERE game = ${config.game}`;
      return row?.fingerprint ?? '';
    },
    async load() {
      const rows = await sql<Array<Omit<StoredDay, 'day' | 'contentVersion'> & { date: string; contentVersion: string }>>`
        SELECT market, day::text AS date, number, content_version AS "contentVersion", content, out_at IS NOT NULL AS out
          FROM daily_country_days WHERE game = ${config.game} ORDER BY market, day`;
      return rows.map(({ date, ...row }) => ({ ...row, day: `${row.market}|${date}`, contentVersion: Number(row.contentVersion) }));
    },
  }, (row) => {
    const date = row.day.slice(row.market.length + 1);
    const day = config.index({ day: date, number: row.number, contentVersion: row.contentVersion, content: row.content });
    return day && { market: row.market, date, out: row.out, day };
  }, { refreshMs: config.refreshMs, now: () => Date.now(), log: logger, label: config.label });

  let sorted: { from: unknown; index: CountryIndex<Day> } | null = null;
  /** The days by country. What a run needs, so days that were taken out are in it. */
  async function strictIndex(): Promise<CountryIndex<Day>> {
    const rows = await store.get();
    if (sorted?.from === rows) return sorted.index;
    const index = new Map<string, CountryDays<Day>>();
    for (const { market, date, out, day } of rows.values()) {
      let own = index.get(market);
      if (!own) index.set(market, own = { all: new Map(), open: new Set() });
      own.all.set(date, day);
      if (!out) own.open.add(date);
    }
    sorted = { from: rows, index };
    return index;
  }
  /** The world's daily never waits on or fails with this: unreadable country days are no country days. */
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
        get: async () => (await strictIndex()).get(market)?.all ?? new Map(),
        stale: () => store.invalidate(),
      }));
    }
    return service;
  }

  /** A run's country never changes, so it is read once. */
  const known = new Map<string, string>();
  function remember(runId: string, market: string): void {
    if (known.size >= REMEMBERED_RUNS) known.delete(known.keys().next().value!);
    known.set(runId, market);
  }

  /** No country has a day of this game: then nobody's run is asked for its country. Days that cannot be read are no proof of it. */
  const none = (): Promise<boolean> => strictIndex().then((days) => days.size === 0, () => false);

  /** Whose day a run is; the world's when there is no such run, for its service then says so. */
  async function ofRun(runId: string): Promise<string> {
    const seen = known.get(runId);
    if (seen !== undefined) return seen;
    if (await none()) return WORLD;
    const [row] = await sql<Array<{ market: string }>>`SELECT market FROM ${sql.unsafe(config.runs)} WHERE id = ${runId}`;
    if (row) remember(runId, row.market);
    return row?.market ?? WORLD;
  }

  /** Whose day the player has begun, null when none. */
  async function begun(player: DailyPlayer, day: string): Promise<string | null> {
    if (await none()) return null;
    const [row] = await sql<Array<{ market: string }>>`
      SELECT market FROM ${sql.unsafe(config.runs)}
       WHERE ${player.kind === 'member' ? sql`user_id = ${player.userId}` : sql`guest_id = ${player.guestId}`} AND day = ${day}`;
    return row?.market ?? null;
  }

  async function choose({ player, day, home, asked }: Chooser): Promise<string> {
    const has = player && await begun(player, day);
    if (has !== null) return has;
    const days = await index();
    if (days.size === 0) return WORLD;
    if (asked === WORLD_NAME) return WORLD;
    const { games, markets } = await countryDailySwitches.get();
    if (!games.has(config.game)) return WORLD;
    const open = (market: string | null | undefined): market is string => !!market && markets.has(market) && days.get(market)?.open.has(day) === true;
    const market = open(asked) ? asked : open(home) ? home : null;
    if (!market) return WORLD;
    const met = player?.kind === 'member' && config.met ? await config.met(player.userId, days.get(market)!.all.get(day)!) : false;
    return met ? WORLD : market;
  }

  return {
    of,
    ofRun,
    remember,
    choose,
    begun,
    /** The country a client names, if that day exists there; it may be switched off since. */
    async named(asked: string | undefined, day: string): Promise<string | null> {
      if (asked === WORLD_NAME) return WORLD;
      return asked && (await index()).get(asked)?.all.has(day) ? asked : null;
    },
    /** Whether two players can have different days now: then nothing about "today" may be kept for everybody. */
    async split(): Promise<boolean> {
      const { games, markets } = await countryDailySwitches.get();
      return games.has(config.game) && markets.size > 0 && (await index()).size > 0;
    },
    /** The days countries that are on can start, for these dates. */
    async open(dates: readonly string[]): Promise<Day[]> {
      const [{ games, markets }, days] = [await countryDailySwitches.get(), await index()];
      if (!games.has(config.game)) return [];
      return [...days].flatMap(([market, own]) => (markets.has(market) ? dates.filter((d) => own.open.has(d)).map((d) => own.all.get(d)!) : []));
    },
    refresh: () => store.invalidate(),
  };
}
