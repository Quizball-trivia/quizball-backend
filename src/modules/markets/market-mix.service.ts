import { sql } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { EVEN, weightsFor, type MixLevel, type MixRow, type WeightOf } from './market-mix.logic.js';
import { marketsService } from './markets.service.js';

// HQ changes reach every replica within this time.
const TTL_MS = 60_000;
const cache = new Map<string, { at: number; rows: MixRow[] }>();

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

async function rowsOf(game: string): Promise<MixRow[]> {
  const known = cache.get(game);
  if (known && Date.now() - known.at < TTL_MS) return known.rows;
  try {
    const rows = await marketMixRepo.list(game);
    cache.set(game, { at: Date.now(), rows });
    return rows;
  } catch (error) {
    logger.warn({ err: error, game }, 'Market mix unavailable: the last one read (or none) is used');
    // Tried again after a full TTL, not on every match of an outage.
    cache.set(game, { at: Date.now(), rows: known?.rows ?? [] });
    return known?.rows ?? [];
  }
}

export const marketMixService = {
  forget(): void {
    cache.clear();
  },

  /**
   * How likely each category and question tag of the game should be for the people in this match (computer players are
   * nobody's audience). Never fails: without the settings or the players' countries everything is as likely as before.
   */
  async forMatch(game: string, userIds: string[]): Promise<{ category: WeightOf; tag: WeightOf }> {
    const rows = await rowsOf(game);
    if (rows.length === 0 || userIds.length === 0) return { category: EVEN, tag: EVEN };
    const players = await marketsService.forPlayers(userIds);
    return { category: weightsFor(rows, 'category', players), tag: weightsFor(rows, 'tag', players) };
  },
};
