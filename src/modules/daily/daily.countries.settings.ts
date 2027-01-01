import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';

// Which countries get content of their own in which daily, as HQ keeps it (harness.policies). Off unless a switch says on.
// A read that fails keeps the last answer for a while: a database that is slow for a moment changes nobody's daily.

const KEYS = { all: 'local-content.on', game: /^local-content\.game\.([a-z0-9-]{1,40})\.on$/, market: /^local-content\.market\.([a-z]{2,8})\.on$/, places: /^local-content\.places\.([a-z][a-z-]{0,39})$/ } as const;

export interface CountryDailySwitches {
  games: ReadonlySet<string>;
  markets: ReadonlySet<string>;
  /** By the daily's own key ('moneyDrop'): how many of a member's set are the country's. */
  places: ReadonlyMap<string, number>;
}
/**
 * The dailies whose scores a season cup adds up. Whether a run of a country's day counts there is the owner's decision
 * (local-content.game.<key>.cup): until it is made, the game has no countries' days, whatever its switch says.
 */
const CUP_GAMES: ReadonlySet<string> = new Set(['shared-player', 'tenable', 'football-race']);
export const cupKey = (game: string): string => `local-content.game.${game}.cup`;
export type CupRule = 'counts' | 'apart';
/** Pure. Anything else than the two words is no decision. */
export const cupRuleOf = (value: unknown): CupRule | null => (value === 'counts' || value === 'apart' ? value : null);
/** Whether the owner has decided it, read now and from nobody's memory. Only for a game with a cup. */
export const cupDecided = async (game: string, db: typeof sql = sql): Promise<boolean> =>
  cupRuleOf((await db<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${cupKey(game)}`)[0]?.value) !== null;
/**
 * A country's repo of a game with a cup: while the owner has not decided, its day is as good as taken out. Asked once more in the transaction that
 * writes the run, after it has waited for the day. Unreadable there: not decided. Who has begun goes on, as on any day that was taken out.
 */
export function whileDecided<Repo extends { takenOut?(tx: TransactionSql, day: string): Promise<boolean> }>(game: string, repo: Repo): Repo {
  return {
    ...repo,
    takenOut: async (tx: TransactionSql, day: string) =>
      (await repo.takenOut!(tx, day)) || !(await (tx.savepoint((s) => cupDecided(game, s as unknown as typeof sql)) as Promise<boolean>).catch(() => false)),
  };
}
/** The words of seasons that were played before the word was changed: by the number of the last season each held for. Written by the database (migration 20270102100400). */
export const cupUntilKey = (game: string): string => `${cupKey(game)}.until`;
/** Pure: the word a season was played under. */
export function cupRuleIn(season: number, now: unknown, until: unknown): CupRule | null {
  const kept = Object.entries(until && typeof until === 'object' ? until : {}).filter(([last]) => Number(last) >= season).sort(([a], [b]) => Number(a) - Number(b));
  return cupRuleOf(kept.length ? kept[0]![1] : now);
}

const OFF: CountryDailySwitches = { games: new Set(), markets: new Set(), places: new Map() };
const MOST_PLACES = 5;
const TTL_MS = 30_000;
const AGAIN_MS = 3_000;
const KEEP_MS = 10 * 60_000;

/** Pure. */
export function switchesOf(rows: ReadonlyArray<{ key: string; value: unknown }>): CountryDailySwitches {
  if (!rows.some((r) => r.key === KEYS.all && r.value === true)) return OFF;
  const on = (pattern: RegExp) => new Set(rows.flatMap((r) => { const m = pattern.exec(r.key); return m && r.value === true ? [m[1]!] : []; }));
  const places = new Map(rows.flatMap(({ key, value }) => {
    const m = KEYS.places.exec(key);
    return m && typeof value === 'number' && Number.isInteger(value) && value > 0 ? [[m[1]!.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()), Math.min(MOST_PLACES, value)] as const] : [];
  }));
  const decided = (game: string) => !CUP_GAMES.has(game) || cupRuleOf(rows.find((r) => r.key === cupKey(game))?.value) !== null;
  return { games: new Set([...on(KEYS.game)].filter(decided)), markets: on(KEYS.market), places };
}

/** Pure: the games with a switch of their own, on or off. A switch is turned off and never deleted, so a game without one has never had a country's day. */
const switchedEver = (rows: ReadonlyArray<{ key: string }>): ReadonlySet<string> => new Set(rows.flatMap((r) => KEYS.game.exec(r.key)?.[1] ?? []));
/** Of the last time the switches could be read. */
let ever: ReadonlySet<string> | null = null;

let cached: { switches: CountryDailySwitches; until: number; readAt: number } | null = null;
let inflight: Promise<CountryDailySwitches> | null = null;

async function read(): Promise<CountryDailySwitches> {
  try {
    const rows = await sql<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key LIKE 'local-content.%'`;
    const switches = switchesOf(rows);
    ever = switchedEver(rows);
    cached = { switches, until: Date.now() + TTL_MS, readAt: Date.now() };
  } catch (error) {
    const known = cached && Date.now() - cached.readAt < KEEP_MS ? cached : { switches: OFF, readAt: 0 };
    logger.warn({ err: error, on: known.switches.markets.size }, 'Switches of the country days could not be read; the last ones stay for ten minutes, then the world has one day');
    cached = { ...known, until: Date.now() + AGAIN_MS };
  }
  return cached.switches;
}

export const countryDailySwitches = {
  get(): Promise<CountryDailySwitches> {
    if (cached && cached.until > Date.now()) return Promise.resolve(cached.switches);
    inflight ??= read().finally(() => { inflight = null; });
    return inflight;
  },
  /** Somebody read the settings for something else (local-questions.ts, every minute): they are known here too. */
  learn(rows: ReadonlyArray<{ key: string; value: unknown }>): void {
    cached = { switches: switchesOf(rows), until: Date.now() + TTL_MS, readAt: Date.now() };
    ever = switchedEver(rows);
  },
  /** What stands in memory, for a request that waits for nobody and asks nobody. */
  known(): CountryDailySwitches {
    return cached && Date.now() - cached.readAt < KEEP_MS ? cached.switches : OFF;
  },
  /** Whether the game was ever given a switch, out of memory. Null: this server could not read them yet. */
  ever: (game: string): boolean | null => ever && ever.has(game),
  forget(): void { cached = null; ever = null; },
};
