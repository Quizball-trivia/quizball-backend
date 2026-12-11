import { randomUUID } from 'node:crypto';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { getRedisClient } from '../../realtime/redis.js';
import { HQ_WARM_WINDOWS, hqAnalyticsService } from '../hq/hq.analytics.service.js';
import { hqMainNumbers } from '../hq/hq.main-numbers.js';
import { analyticsBoardService } from './analytics-board.service.js';

const FIRST_TICK_MS = 15_000;
const INTERVAL_MS = 8 * 60_000;
const LEASE_KEY = 'analytics:board:warmer:lease:v1';
const LEASE_MS = 7 * 60_000;

let timer: ReturnType<typeof setInterval> | undefined;
let firstTick: ReturnType<typeof setTimeout> | undefined;
let stopped = false;
let running: Promise<void> | undefined;

async function acquireClusterLease(token: string): Promise<boolean> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return true;
  try {
    const claimed = await redis.set(LEASE_KEY, token, { NX: true, PX: LEASE_MS });
    return claimed === 'OK';
  } catch (err) {
    logger.warn({ err }, 'Analytics board warmer lease acquire failed');
    return false;
  }
}

async function releaseClusterLease(token: string): Promise<void> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return;
  try {
    const current = await redis.get(LEASE_KEY);
    if (current === token) await redis.del(LEASE_KEY);
  } catch {
    // Lease expires automatically if release fails.
  }
}

async function warmHqViews(shouldStop: () => boolean): Promise<{ warmed: number; skipped: number; failed: number }> {
  let warmed = 0;
  let skipped = 0;
  let failed = 0;
  const tasks: Array<{ name: string; run: () => Promise<'warmed' | 'skipped'> }> = [
    { name: 'hq:main', run: () => hqMainNumbers.warm() },
    ...HQ_WARM_WINDOWS.map((d) => ({ name: `hq:players:${d}`, run: () => hqAnalyticsService.warmPlayers(d) })),
    ...HQ_WARM_WINDOWS.map((d) => ({ name: `hq:website:${d}`, run: () => hqAnalyticsService.warmWebsite(d) })),
  ];
  for (const t of tasks) {
    if (shouldStop()) break;
    try {
      const outcome = await t.run();
      if (outcome === 'warmed') warmed += 1;
      else skipped += 1;
    } catch (err) {
      failed += 1;
      logger.warn({ err, scope: t.name }, 'HQ analytics warmup scope failed');
    }
  }
  return { warmed, skipped, failed };
}

/** Warm all stale/cold HQ analytics views & dashboard tiles for today's Georgia day, one low-priority query at a time. */
export async function runAnalyticsBoardWarmup(shouldStop: () => boolean = () => stopped): Promise<void> {
  const token = randomUUID();
  if (!(await acquireClusterLease(token))) return;
  const startedAt = Date.now();
  try {
    const hqStats = await warmHqViews(shouldStop);
    const stats = await analyticsBoardService.warmStaleTiles(shouldStop);
    if (hqStats.warmed > 0 || hqStats.failed > 0 || stats.warmed > 0 || stats.failed > 0) {
      logger.info(
        {
          hqWarmed: hqStats.warmed,
          hqSkipped: hqStats.skipped,
          hqFailed: hqStats.failed,
          ...stats,
          durationMs: Date.now() - startedAt,
        },
        'Analytics board tile cache warmup sweep completed',
      );
    }
  } finally {
    await releaseClusterLease(token);
  }
}

function tick(): void {
  if (running || stopped) return;
  running = runAnalyticsBoardWarmup()
    .catch((err) => logger.warn({ err }, 'Analytics board tile warmup failed'))
    .finally(() => { running = undefined; });
}

export function startAnalyticsBoardWarmer(): void {
  if (timer || !config.ANALYTICS_BOARD_WARMER_ENABLED) return;
  if (config.NODE_ENV !== 'prod' && config.NODE_ENV !== 'staging') return;
  stopped = false;
  firstTick = setTimeout(tick, FIRST_TICK_MS);
  firstTick.unref();
  timer = setInterval(tick, INTERVAL_MS);
  timer.unref();
}

export async function stopAnalyticsBoardWarmer(): Promise<void> {
  stopped = true;
  if (firstTick) clearTimeout(firstTick);
  if (timer) clearInterval(timer);
  firstTick = undefined;
  timer = undefined;
  await running;
}
