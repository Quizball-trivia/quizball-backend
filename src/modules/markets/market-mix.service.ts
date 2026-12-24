import { randomInt } from 'node:crypto';
import { sql } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { EVEN, weightsFor, type MixLevel, type MixRow, type WeightOf } from './market-mix.logic.js';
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
  /** One player's own levels, that player drawn at random: for an all-or-nothing rule that averages cannot decide. */
  oneCategory: WeightOf;
}
const EVEN_MIX: MatchMix = { category: EVEN, tag: EVEN, oneCategory: EVEN };

async function mixFor(game: string, userIds: string[]): Promise<MatchMix> {
  const rows = await rowsOf(game);
  if (rows.length === 0) return EVEN_MIX;
  const players = await playerMarkets([...new Set(userIds)]);
  if (players.length === 0) return EVEN_MIX;
  const one = players[randomInt(0, players.length)];
  return { category: weightsFor(rows, 'category', players), tag: weightsFor(rows, 'tag', players), oneCategory: weightsFor(rows, 'category', [one]) };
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
  async forMatch(game: string, userIds: string[]): Promise<MatchMix> {
    if (userIds.length === 0) return EVEN_MIX;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<MatchMix>((resolve) => {
      timer = setTimeout(() => {
        logger.warn({ game }, 'Market mix took too long: this match is dealt evenly');
        resolve(EVEN_MIX);
      }, WAIT_MS);
    });
    try {
      return await Promise.race([mixFor(game, userIds), late]);
    } catch (error) {
      logger.warn({ err: error, game }, "Market mix unavailable for these players: this match is dealt evenly");
      return EVEN_MIX;
    } finally {
      clearTimeout(timer);
    }
  },
};
