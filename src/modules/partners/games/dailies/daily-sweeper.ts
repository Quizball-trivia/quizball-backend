/** Settles abandoned partner daily plays on every replica (SKIP LOCKED: replicas never settle the same play). */

import { startSweepInterval } from '../../../../core/sweep-interval.js';
import { logger } from '../../../../core/logger.js';
import { sweepAbandonedDailyPlays } from './daily-play.service.js';

const INTERVAL_MS = 15_000;
let stopTimer: (() => void) | null = null;
let inFlight: Promise<void> | null = null;

export function startPartnerDailiesSweeper(): void {
  if (stopTimer) return;
  stopTimer = startSweepInterval(() => {
    if (inFlight) return;
    inFlight = sweepAbandonedDailyPlays()
      .then((settled) => {
        if (settled > 0) logger.info({ settled }, 'partner dailies sweeper settled abandoned plays');
      })
      .catch((error) => logger.error({ err: error }, 'partner dailies sweeper failed'))
      .finally(() => {
        inFlight = null;
      });
  }, INTERVAL_MS);
}

export async function stopPartnerDailiesSweeper(): Promise<void> {
  stopTimer?.();
  stopTimer = null;
  await inFlight;
}
