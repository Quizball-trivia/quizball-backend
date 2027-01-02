import { config } from '../../core/config.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { getRedisClient } from '../../realtime/redis.js';
import { addDays, georgiaToday } from './analytics-board.days.js';
import { internalEmails, readOnly, type ReadPriority } from './analytics-board.db.js';
import { hasAnonDistinctIdColumn } from './analytics-board.sql.js';
import { personsRepo, type PersonsQuery, type PersonsPage } from './analytics-board.persons.js';
import { personRepo, type PersonDetail, type PersonEvent, type PersonEventsQuery, type PersonParams } from './analytics-board.person.js';
import type { TileDef, TileResult, TileRow } from './analytics-board.types.js';
import { snapshotTile, usesSnapshot } from './analytics-board.snapshots.js';
import { activeUsersTiles } from './tiles/active-users.js';
import { eventsMiscTiles } from './tiles/events-misc.js';
import { extraDbTiles } from './tiles/extra-db.js';
import { freecrocoTiles } from './tiles/freecroco.js';
import { graphicsTiles } from './tiles/graphics.js';
import { journeysTiles } from './tiles/journeys.js';
import { matchesTiles } from './tiles/matches.js';
import { monitoringTiles } from './tiles/monitoring.js';
import { playersTiles } from './tiles/players.js';
import { seoTiles } from './tiles/seo.js';
import { shortsTiles } from './tiles/shorts.js';
import { tableDerbyTiles } from './tiles/table-derby.js';

// Pinned dashboards' tile sets come first so the background warmer heats them first after midnight or deploy.
const TILES = new Map<string, TileDef>([
  ...activeUsersTiles,
  ...freecrocoTiles,
  ...tableDerbyTiles,
  ...seoTiles,
  ...journeysTiles,
  ...matchesTiles,
  ...playersTiles,
  ...monitoringTiles,
  ...eventsMiscTiles,
  ...extraDbTiles,
  ...shortsTiles,
  ...graphicsTiles,
].map((t) => [t.id, t]));

const seoIds = new Set(seoTiles.map((tile) => tile.id));
// First visible cards in SEO & Acquisition. Fill these before revisiting stale charts.
const acquisitionFirstCards = ['11459126', '11459131', '11627699', '10963142'];

/** Within this window a cached tile is served with zero DB queries. Past it (same Georgia day), it is served
 *  immediately while a background refresh updates L1 + Redis (stale-while-revalidate). */
export const TILE_FRESH_MS = 5 * 60_000;
/** Shared Redis TTL covers a full Georgia day; keys include the Georgia date so midnight naturally rotates them. */
const REDIS_TTL_SECONDS = 24 * 60 * 60;
/** Per-tile Redis lock prevents multiple replicas from recomputing the same stale tile in parallel. */
const REVALIDATE_LOCK_MS = 60_000;
const REDIS_MGET_CHUNK = 50;
const WARMER_PAUSE_MS = 50;

const TILE_KEY_PREFIX = 'analytics:board:tile:v1';
const LOCK_KEY_PREFIX = 'analytics:board:lock:v1';

interface CachedTile {
  at: number;
  day: string;
  result: TileResult;
}

export interface TilesBatchResult {
  tiles: Record<string, TileResult>;
  missing: string[];
  errors: Record<string, string>;
}

const memoryCache = new Map<string, CachedTile>();
// Single-flight live computations keyed by `${day}:${id}` so concurrent callers (and Refresh) share one query.
const inflight = new Map<string, Promise<TileResult>>();
// Tracks in-progress background revalidations (including the Redis lock probe) so repeated SWR hits don't pile up.
const revalidating = new Set<string>();

let warnedNoInternal = false;

function redisTileKey(day: string, id: string): string {
  return `${TILE_KEY_PREFIX}:${day}:${id}`;
}

function redisLockKey(day: string, id: string): string {
  return `${LOCK_KEY_PREFIX}:${day}:${id}`;
}

function parseCachedTile(raw: string | null, expectedDay: string): CachedTile | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedTile>;
    if (
      typeof parsed?.at === 'number'
      && Number.isFinite(parsed.at)
      && parsed.day === expectedDay
      && parsed.result
      && typeof parsed.result.id === 'string'
      && Array.isArray(parsed.result.rows)
    ) {
      return parsed as CachedTile;
    }
  } catch {
    // Ignore corrupt cache payload and fall through to live compute.
  }
  return null;
}

async function readRedisTiles(ids: string[], day: string): Promise<Map<string, CachedTile>> {
  const hits = new Map<string, CachedTile>();
  if (ids.length === 0) return hits;
  const redis = getRedisClient();
  if (!redis?.isOpen) return hits;

  try {
    for (let i = 0; i < ids.length; i += REDIS_MGET_CHUNK) {
      const chunkIds = ids.slice(i, i + REDIS_MGET_CHUNK);
      const keys = chunkIds.map((id) => redisTileKey(day, id));
      const values = await redis.mGet(keys);
      for (let j = 0; j < chunkIds.length; j += 1) {
        const parsed = parseCachedTile(values[j] ?? null, day);
        if (parsed) hits.set(chunkIds[j], parsed);
      }
    }
  } catch (err) {
    logger.warn({ err, count: ids.length }, 'Analytics tile Redis batch read failed');
  }
  return hits;
}

// Retain the original computation time and label the reporting day in the card.
async function previousSeoResults(ids: string[], day: string): Promise<Map<string, TileResult>> {
  const yesterday = addDays(day, -1);
  const results = new Map<string, TileResult>();
  const cold: string[] = [];
  const publish = (id: string, hit: CachedTile) => {
    if (hit.day !== yesterday || hit.result.id !== id || Date.now() - hit.at >= REDIS_TTL_SECONDS * 1000) return;
    results.set(id, {
      ...hit.result,
      note: [`Reporting through ${yesterday} (Tbilisi).`, hit.result.note].filter(Boolean).join(' '),
    });
  };
  for (const id of ids) {
    if (!seoIds.has(id)) continue;
    const hit = memoryCache.get(id);
    if (hit?.day === yesterday) publish(id, hit);
    if (!results.has(id)) cold.push(id);
  }
  for (const [id, hit] of await readRedisTiles(cold, yesterday)) publish(id, hit);
  return results;
}

async function writeRedisTile(entry: CachedTile): Promise<void> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return;
  try {
    await redis.set(redisTileKey(entry.day, entry.result.id), JSON.stringify(entry), { EX: REDIS_TTL_SECONDS });
  } catch (err) {
    logger.warn({ err, tileId: entry.result.id }, 'Analytics tile Redis write failed');
  }
}

async function tryAcquireRevalidateLock(day: string, id: string): Promise<boolean> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return true;
  try {
    const claimed = await redis.set(redisLockKey(day, id), '1', { NX: true, PX: REVALIDATE_LOCK_MS });
    return claimed === 'OK';
  } catch (err) {
    logger.warn({ err, tileId: id }, 'Analytics tile revalidate lock failed');
    return true;
  }
}

async function compute(def: TileDef, priority: ReadPriority): Promise<TileResult> {
  const internal = internalEmails();
  if (internal.length === 0 && config.NODE_ENV !== 'local' && !warnedNoInternal) {
    warnedNoInternal = true;
    logger.warn('ANALYTICS_INTERNAL_EMAILS is not set: team accounts on personal emails are counted as players');
  }
  let read: { rows: TileRow[]; uncounted: number };
  try {
    read = await readOnly(async (tx) => {
      const hasAnonCol = await hasAnonDistinctIdColumn(tx);
      const r = [...(await def.run(tx, { internal, hasAnonCol }))];
      if (!def.from) return { rows: r, uncounted: 0 };
      // Past days the audience worker has not finalised (never refreshed, or reopened for a recount) can read low;
      // today is always partial and refreshed every 10 minutes, so it is not flagged.
      const today = georgiaToday();
      const [c] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM generate_series(${def.from()}::date, ${today}::date - 1, interval '1 day') d
         WHERE NOT EXISTS (SELECT 1 FROM audience.refresh_state s WHERE s.day = d::date AND s.complete)`;
      return { rows: r, uncounted: c?.n ?? 0 };
    }, { priority });
  } catch (error) {
    // A table a release has not created yet (analytics.events before its migration) must read as "no data", not 500.
    if ((error as { code?: string })?.code !== '42P01') throw error;
    read = { rows: [], uncounted: 0 };
  }
  const { rows, uncounted } = read;
  const notes = [def.note, uncounted > 0 ? `${uncounted} past day(s) in this range are still being counted and may read low.` : null];
  return {
    id: def.id,
    columns: rows[0] ? Object.keys(rows[0]) : [],
    rows,
    note: notes.filter(Boolean).join(' ') || null,
    computedAt: new Date().toISOString(),
  };
}

function computeAndCache(def: TileDef, day: string, priority: ReadPriority): Promise<TileResult> {
  const key = `${day}:${def.id}`;
  const running = inflight.get(key);
  if (running) return running;

  const promise = compute(def, priority).then((result) => {
    const entry: CachedTile = { at: Date.now(), day, result };
    // Never overwrite a newer Georgia day's entry with a computation that started before midnight.
    const existing = memoryCache.get(def.id);
    if (!existing || existing.day <= day) memoryCache.set(def.id, entry);
    void writeRedisTile(entry);
    return result;
  });

  inflight.set(key, promise);
  promise.finally(() => {
    if (inflight.get(key) === promise) inflight.delete(key);
  }).catch(() => {});
  return promise;
}

function scheduleRevalidate(def: TileDef, day: string): void {
  const key = `${day}:${def.id}`;
  if (inflight.has(key) || revalidating.has(key)) return;
  revalidating.add(key);

  void (async () => {
    try {
      if (!(await tryAcquireRevalidateLock(day, def.id))) return;
      await computeAndCache(def, day, 'background');
    } catch (err) {
      logger.warn({ err, tileId: def.id }, 'Analytics tile background refresh failed');
    } finally {
      revalidating.delete(key);
    }
  })();
}

export const analyticsBoardService = {
  tileIds(): string[] {
    return [...TILES.keys()];
  },

  /** One tile's rows; served from L1 memory / L2 Redis with stale-while-revalidate within the same Georgia day. */
  async tile(id: string, fresh = false): Promise<TileResult> {
    const def = TILES.get(id);
    if (!def) throw new AppError('Tile not available yet', 404, ErrorCode.NOT_FOUND, { reason: 'not_ported' });
    if (usesSnapshot(id)) return snapshotTile(def);
    // A result from before Georgia midnight answers "today" for the wrong day.
    const day = georgiaToday();
    const now = Date.now();

    if (!fresh) {
      const memHit = memoryCache.get(id);
      if (memHit && memHit.day === day) {
        if (now - memHit.at >= TILE_FRESH_MS) scheduleRevalidate(def, day);
        return memHit.result;
      }

      const redisHits = await readRedisTiles([id], day);
      const redisHit = redisHits.get(id);
      if (redisHit) {
        memoryCache.set(id, redisHit);
        if (now - redisHit.at >= TILE_FRESH_MS) scheduleRevalidate(def, day);
        return redisHit.result;
      }
      const previous = (await previousSeoResults([id], day)).get(id);
      if (previous) {
        scheduleRevalidate(def, day);
        return previous;
      }
    }

    return computeAndCache(def, day, 'interactive');
  },

  /**
   * Fetch many tiles in one round-trip. Checks L1 memory, then one Redis MGET for the rest, returning fresh and
   * stale-same-day hits immediately (revalidating stale ones in the background) and computing only true misses.
   * cachedOnly=true skips DB computation completely (used by dashboard list preloading).
   */
  async tilesBatch(
    ids: string[],
    opts: { fresh?: boolean; cachedOnly?: boolean } = {},
  ): Promise<TilesBatchResult> {
    const fresh = Boolean(opts.fresh);
    const cachedOnly = Boolean(opts.cachedOnly);
    const uniqueIds = [...new Set(ids)];

    const tiles: Record<string, TileResult> = {};
    const missing: string[] = [];
    const errors: Record<string, string> = {};
    const defs: TileDef[] = [];

    const snapshots: TileDef[] = [];
    for (const id of uniqueIds) {
      const def = TILES.get(id);
      if (!def) missing.push(id);
      else if (usesSnapshot(id)) snapshots.push(def);
      else defs.push(def);
    }

    await Promise.all(snapshots.map(async (def) => {
      try {
        tiles[def.id] = await snapshotTile(def);
      } catch {
        errors[def.id] = 'Analytics snapshot unavailable.';
      }
    }));
    // A storage read can span Georgia midnight. Use the day at the cache lookup.
    const now = Date.now();
    const day = georgiaToday(new Date(now));
    const needRedis: TileDef[] = [];
    const needCompute: TileDef[] = [];

    if (!fresh) {
      for (const def of defs) {
        const memHit = memoryCache.get(def.id);
        if (memHit && memHit.day === day) {
          tiles[def.id] = memHit.result;
          if (now - memHit.at >= TILE_FRESH_MS && !cachedOnly) scheduleRevalidate(def, day);
        } else {
          needRedis.push(def);
        }
      }

      if (needRedis.length > 0) {
        const redisHits = await readRedisTiles(needRedis.map((d) => d.id), day);
        const previous = await previousSeoResults(needRedis.map((d) => d.id).filter((id) => !redisHits.has(id)), day);
        for (const def of needRedis) {
          const hit = redisHits.get(def.id);
          if (hit) {
            memoryCache.set(def.id, hit);
            tiles[def.id] = hit.result;
            if (now - hit.at >= TILE_FRESH_MS && !cachedOnly) scheduleRevalidate(def, day);
          } else if (previous.has(def.id)) {
            tiles[def.id] = previous.get(def.id)!;
            if (!cachedOnly) scheduleRevalidate(def, day);
          } else if (!cachedOnly) {
            needCompute.push(def);
          }
        }
      }
    } else {
      needCompute.push(...defs);
    }

    if (needCompute.length > 0) {
      const settled = await Promise.allSettled(
        needCompute.map((def) => computeAndCache(def, day, 'interactive')),
      );
      for (let i = 0; i < needCompute.length; i += 1) {
        const def = needCompute[i];
        const res = settled[i];
        if (res.status === 'fulfilled') {
          tiles[def.id] = res.value;
        } else {
          logger.warn({ err: res.reason, tileId: def.id }, 'Analytics batch tile compute failed');
          errors[def.id] = 'Could not load this chart.';
        }
      }
    }

    return { tiles, missing, errors };
  },

  /**
   * Gently warms any tile missing or older than TILE_FRESH_MS for today's Georgia day.
   * Runs one tile at a time through the low-priority DB slot with a brief pause between tiles.
   */
  async warmStaleTiles(shouldStop: () => boolean = () => false): Promise<{ warmed: number; skipped: number; failed: number }> {
    const day = georgiaToday();
    const now = Date.now();
    const allDefs = [...TILES.values()].filter((def) => !usesSnapshot(def.id));
    const redisHits = await readRedisTiles(allDefs.map((d) => d.id), day);

    let warmed = 0;
    let skipped = 0;
    let failed = 0;

    const priority = (def: TileDef) => {
      if (redisHits.has(def.id) || memoryCache.get(def.id)?.day === day) return acquisitionFirstCards.length + 1;
      const position = acquisitionFirstCards.indexOf(def.id);
      return position >= 0 ? position : acquisitionFirstCards.length;
    };
    allDefs.sort((a, b) => priority(a) - priority(b));
    for (const def of allDefs) {
      if (shouldStop()) break;
      // Stop early if Georgia midnight rolled over; the next sweep will warm the new day cleanly.
      if (georgiaToday() !== day) break;

      const hit = redisHits.get(def.id) ?? memoryCache.get(def.id);
      if (hit && hit.day === day && now - hit.at < TILE_FRESH_MS) {
        memoryCache.set(def.id, hit);
        skipped += 1;
        continue;
      }

      if (inflight.has(`${day}:${def.id}`)) {
        skipped += 1;
        continue;
      }

      if (!(await tryAcquireRevalidateLock(day, def.id))) {
        skipped += 1;
        continue;
      }

      try {
        await computeAndCache(def, day, 'background');
        warmed += 1;
      } catch (err) {
        failed += 1;
        logger.warn({ err, tileId: def.id }, 'Analytics warmer tile failed');
      }

      if (!shouldStop() && WARMER_PAUSE_MS > 0) {
        await new Promise((r) => setTimeout(r, WARMER_PAUSE_MS));
      }
    }

    return { warmed, skipped, failed };
  },

  /** Test-only helper to clear in-memory caches between cases. */
  _resetCacheForTest(): void {
    memoryCache.clear();
    inflight.clear();
    revalidating.clear();
  },

  persons(q: PersonsQuery): Promise<PersonsPage> {
    return readOnly((tx) => personsRepo.list(tx, q, { internal: internalEmails() }));
  },

  async person(p: PersonParams): Promise<PersonDetail> {
    // One snapshot: identity, browser ownership, totals and latest-device rows must describe the same moment.
    const found = await readOnly((tx) => personRepo.detail(tx, p), { snapshot: true });
    if (!found) throw new AppError('Person not found', 404, ErrorCode.NOT_FOUND);
    return found;
  },

  async personEvents(
    p: PersonParams, q: PersonEventsQuery,
  ): Promise<{ events: PersonEvent[]; nextBefore: string | null; tracked: boolean }> {
    const page = await readOnly((tx) => personRepo.events(tx, p, q), { snapshot: true });
    if (!page) throw new AppError('Person not found', 404, ErrorCode.NOT_FOUND);
    return page;
  },
};
