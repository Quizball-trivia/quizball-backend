import { randomInt } from 'node:crypto';
import { sql } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { EVEN, OTHER_MARKET, weightsFor, type MixLevel, type MixRow, type WeightOf } from './market-mix.logic.js';
import { playerMarkets } from './markets.service.js';

// HQ changes reach every replica within this time.
const TTL_MS = 60_000;
/** Longest a match start waits here in all; after it the match is dealt evenly. */
const WAIT_MS = 800;
const cache = new Map<string, { at: number; rows: MixRow[] }>();
const reading = new Map<string, Promise<MixRow[]>>();
let generation = 0;

export interface StoredMixRow extends MixRow { set_by: string | null; updated_at: Date }

export const marketMixRepo = {
  async list(game: string): Promise<StoredMixRow[]> {
    return sql<StoredMixRow[]>`
      SELECT market, scope, key, level, set_by, updated_at FROM market_mix WHERE game = ${game} ORDER BY market, scope, key`;
  },

  /** 'normal' is no row at all. */
  async set(row: { market: string; game: string; scope: 'category' | 'tag'; keys: string[]; level: MixLevel; by: string }): Promise<void> {
    if (row.keys.length === 0) return;
    if (row.level === 'normal') {
      await sql`DELETE FROM market_mix WHERE market = ${row.market} AND game = ${row.game} AND scope = ${row.scope} AND key = ANY(${row.keys}::text[])`;
      return;
    }
    await sql`
      INSERT INTO market_mix (market, game, scope, key, level, set_by)
      SELECT ${row.market}, ${row.game}, ${row.scope}, k, ${row.level}, ${row.by} FROM unnest(${row.keys}::text[]) AS k
      ON CONFLICT (market, game, scope, key) DO UPDATE SET level = EXCLUDED.level, set_by = EXCLUDED.set_by, updated_at = now()`;
  },
};

/** One read for everybody who needs it; a failed one is tried again after a full TTL, not on every match of an outage. */
function read(game: string): Promise<MixRow[]> {
  const running = reading.get(game);
  if (running) return running;
  const started = generation;
  const keep = (rows: MixRow[]) => {
    if (started === generation) cache.set(game, { at: Date.now(), rows });
    return rows;
  };
  const run: Promise<MixRow[]> = marketMixRepo.list(game)
    .then(keep, (error: unknown) => {
      logger.warn({ err: error, game }, 'Market mix unavailable: the last one read (or none) is used');
      return keep(cache.get(game)?.rows ?? []);
    })
    .finally(() => {
      if (reading.get(game) === run) reading.delete(game);
    });
  reading.set(game, run);
  return run;
}

/** What is known is used at once and renewed behind the match. */
function rowsOf(game: string): MixRow[] | Promise<MixRow[]> {
  const known = cache.get(game);
  if (!known) return read(game);
  if (Date.now() - known.at >= TTL_MS) void read(game);
  return known.rows;
}

/** The settings for one match. */
export interface MatchMix {
  /** Everybody's levels averaged. */
  category: WeightOf;
  tag: WeightOf;
  /** The one market everybody asked about is from; null when they are of several, or it is not known of each of them in time. */
  shared: string | null;
  /** One player's own levels, that player drawn at random: for an all-or-nothing rule that averages cannot decide. */
  oneCategory: WeightOf;
  /** The categories some level is set for: every other one weighs 1. Empty: everything is as likely as without levels. */
  leveled: readonly string[];
}
const EVEN_MIX: MatchMix = { category: EVEN, tag: EVEN, oneCategory: EVEN, leveled: [], shared: null };

async function mixFor(game: string, userIds: string[], wantsShared: boolean): Promise<MatchMix> {
  const rows = await rowsOf(game);
  if (rows.length === 0 && !wantsShared) return EVEN_MIX;
  const people = [...new Set(userIds)];
  const players = await playerMarkets(people);
  if (players.length === 0) return EVEN_MIX;
  const shared = players.length === people.length && players[0] && players.every((m) => m === players[0]) ? players[0] : null;
  const one = players[randomInt(0, players.length)];
  return {
    shared, category: weightsFor(rows, 'category', players), tag: weightsFor(rows, 'tag', players), oneCategory: weightsFor(rows, 'category', [one]),
    leveled: [...new Set(rows.filter((r) => r.scope === 'category' && players.some((p) => (p ?? OTHER_MARKET) === r.market)).map((r) => r.key))],
  };
}

/** Never fails and never waits long: a match is worth more than its mix. */
async function inTime<T>(game: string, work: Promise<T>, even: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      logger.warn({ game }, 'Market mix took too long: this match is dealt evenly');
      resolve(even);
    }, WAIT_MS);
  });
  try {
    return await Promise.race([work, late]);
  } catch (error) {
    logger.warn({ err: error, game }, "Market mix unavailable for these players: this match is dealt evenly");
    return even;
  } finally {
    clearTimeout(timer);
  }
}

export const marketMixService = {
  /** Read once at the start, so the first match does not wait for it. */
  warm(game: string): void { void read(game); },

  forget(): void {
    generation += 1;
    cache.clear();
    reading.clear();
  },

  /**
   * How likely each category and question tag of the game should be for the people in this match (computer players are
   * nobody's audience). Never fails and never waits long: without the settings or the players' countries everything is
   * as likely as before.
   */
  /** `shared`: also when no level is set for the game, because the caller needs to know whether they are from one country. */
  async forMatch(game: string, userIds: string[], { shared = false }: { shared?: boolean } = {}): Promise<MatchMix> {
    return userIds.length === 0 ? EVEN_MIX : inTime(game, mixFor(game, userIds, shared), EVEN_MIX);
  },

  /** As forMatch, for a caller that has already looked up its players' markets: it reads nothing about them. */
  async forMarkets(game: string, players: ReadonlyArray<string | null>): Promise<WeightOf> {
    return players.length === 0 ? EVEN : inTime(game, (async () => weightsFor(await rowsOf(game), 'category', players))(), EVEN);
  },
};
