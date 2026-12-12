import { downloadSnapshot } from './snapshot-storage.js';
import { usesOverview, readOverview, overviewTile } from './overview.js';
import { z } from 'zod';
import { config } from '../../core/config.js';
import { AppError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { addDays, georgiaToday } from './analytics-board.days.js';
import { snapshotIds } from './analytics-board.snapshot-ids.js';
import type { TileDef, TileResult } from './analytics-board.types.js';

// Keep routing independent of payload presence. Even a cold start during an
// outage must not send migrated queries to the gameplay connection pool.
const ids = new Set(snapshotIds);

export function usesSnapshot(id: string): boolean {
  if (usesOverview() && overviewTile(id)) return true;
  const enabled =
    config.NODE_ENV === 'prod'
      ? usesOverview() || config.ANALYTICS_BOARD_SNAPSHOTS === 'clickhouse-prod'
      : config.NODE_ENV === 'staging' && config.ANALYTICS_BOARD_SNAPSHOTS === 'true';
  return enabled && ids.has(id);
}

const snapshot = z.object({
  version: z.literal(1),
  source: z.literal('clickhouse-prod').optional(),
  fromDay: z.string().date().optional(),
  computedAt: z.string().datetime(),
  tiles: z.record(z.array(z.record(z.string().or(z.number().finite()).nullable())).max(500)),
});
type Snapshot = z.infer<typeof snapshot>;

let last: Snapshot | undefined;
let reading: Promise<void> | undefined;
let nextRead = 0;

async function download(): Promise<void> {
  const result = snapshot.parse(await downloadSnapshot('board-v1.json'));
  if (
    config.NODE_ENV === 'prod' &&
    (result.source !== 'clickhouse-prod' ||
      !result.fromDay ||
      result.fromDay > addDays(georgiaToday(new Date(result.computedAt)), -90))
  ) {
    throw new Error('Expected full production history');
  }
  if (
    Date.parse(result.computedAt) > Date.now() + 30_000 ||
    (last && Date.parse(result.computedAt) < Date.parse(last.computedAt)) ||
    [...ids].some((id) => !Object.hasOwn(result.tiles, id))
  ) {
    throw new Error('Invalid or incomplete snapshot');
  }
  last = result;
}

export async function snapshotTile(def: TileDef): Promise<TileResult> {
  const source = usesOverview() && overviewTile(def.id) ? await readOverview() : await readBoard();
  const rows = source.tiles[def.id];
  const stale = Date.now() - Date.parse(source.computedAt) > 120_000;
  const status = `${source.source ? 'ClickHouse. ' : ''}${stale ? 'Delayed. ' : ''}Last updated ${source.computedAt}`;
  return {
    id: def.id,
    ...(source.source ? { engine: 'clickhouse' as const } : {}),
    rows,
    columns: Object.keys(rows[0] ?? {}),
    computedAt: source.computedAt,
    note: [def.note, status].filter(Boolean).join(' '),
  };
}

async function readBoard(): Promise<Snapshot> {
  if (Date.now() >= nextRead) {
    reading ??= download()
      .catch(() => {
        logger.warn('HQ analytics snapshot unavailable, retaining previous results');
      })
      .finally(() => {
        nextRead = Date.now() + 15_000;
        reading = undefined;
      });
    await reading;
  }
  if (!last) throw new AppError('Analytics snapshot unavailable', 503);
  return last;
}
