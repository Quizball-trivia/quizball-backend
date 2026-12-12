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
  const enabled = config.NODE_ENV === 'prod'
    ? config.ANALYTICS_BOARD_SNAPSHOTS === 'clickhouse-prod'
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

const maxBytes = 1024 * 1024;
let last: Snapshot | undefined;
let reading: Promise<void> | undefined;
let nextRead = 0;

async function download(): Promise<void> {
  const key = config.SUPABASE_SERVICE_ROLE_KEY;
  if (!key || !config.SUPABASE_URL) throw new Error('Missing snapshot storage configuration');
  const url = new URL('/storage/v1/object/authenticated/hq-analytics-snapshots/board-v1.json', config.SUPABASE_URL);
  // The storage CDN can briefly serve the old object even with no-cache.
  url.searchParams.set('v', String(Math.floor(Date.now() / 15_000)));
  const response = await fetch(url, {
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(2000), redirect: 'error',
  });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('Snapshot unavailable');
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error('Snapshot too large');
    chunks.push(chunk);
  }
  const result = snapshot.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  if (config.NODE_ENV === 'prod' && (result.source !== 'clickhouse-prod'
    || !result.fromDay || result.fromDay > addDays(georgiaToday(new Date(result.computedAt)), -90))) {
    throw new Error('Expected full production history');
  }
  if (Date.parse(result.computedAt) > Date.now() + 30_000
    || (last && Date.parse(result.computedAt) < Date.parse(last.computedAt))
    || [...ids].some((id) => !Object.hasOwn(result.tiles, id))) {
    throw new Error('Invalid or incomplete snapshot');
  }
  last = result;
}

export async function snapshotTile(def: TileDef): Promise<TileResult> {
  if (Date.now() >= nextRead) {
    reading ??= download().catch(() => {
      logger.warn('HQ analytics snapshot unavailable, retaining previous results');
    }).finally(() => {
      nextRead = Date.now() + 15_000;
      reading = undefined;
    });
    await reading;
  }
  if (!last) throw new AppError('Analytics snapshot unavailable', 503);
  const rows = last.tiles[def.id];
  const stale = Date.now() - Date.parse(last.computedAt) > 5 * 60_000;
  const status = `${last.source ? 'ClickHouse. ' : ''}${stale ? 'Delayed. ' : ''}Last updated ${last.computedAt}`;
  return {
    id: def.id, rows, columns: Object.keys(rows[0] ?? {}), computedAt: last.computedAt,
    note: [def.note, status].filter(Boolean).join(' '),
  };
}
