import type { Tx } from './analytics-board.db.js';
import type { Ctx } from './analytics-board.sql.js';

export type TileRow = Record<string, string | number | null>;

export interface TileDef {
  /** The PostHog insight id the tile replaces. */
  id: string;
  /** Shown under the tile when the DB version knowingly differs from the PostHog definition. */
  note?: string;
  /** First Georgia day the tile reads from audience.player_days, so days not counted yet can be flagged. */
  from?: () => string;
  run(tx: Tx, ctx: Ctx): PromiseLike<readonly TileRow[]>;
}

export interface TileResult {
  engine?: 'clickhouse';
  id: string;
  columns: string[];
  rows: TileRow[];
  note: string | null;
  computedAt: string;
}
