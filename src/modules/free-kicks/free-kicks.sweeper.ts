import { freeKicksService } from './free-kicks.service.js';
import { startSweepInterval } from '../../core/sweep-interval.js';
import { logger } from '../../core/logger.js';

/**
 * Interval worker that auto-settles abandoned rounds (post-goal pots cash out,
 * mid-attack abandons expire). Safe with multiple replicas: the service claims
 * rounds FOR UPDATE SKIP LOCKED, so concurrent sweeps and live player actions
 * never fight.
 *
 * Runs regardless of FREE_KICKS_ENABLED — the kill switch blocks only new
 * rounds; existing liabilities must always settle.
 */

const SWEEP_INTERVAL_MS = 15_000;

let stopTimer: (() => void) | null = null;
let inFlight = false;

export function startFreeKicksSweeper(): void {
  if (stopTimer) return;
  stopTimer = startSweepInterval(() => {
    if (inFlight) return;
    inFlight = true;
    void freeKicksService
      .sweepStaleRounds()
      .then(({ settled }) => {
        if (settled > 0) logger.info({ settled }, 'free-kicks sweeper settled stale rounds');
      })
      .catch((error) => {
        logger.error({ error }, 'free-kicks sweeper tick failed');
      })
      .finally(() => {
        inFlight = false;
      });
  }, SWEEP_INTERVAL_MS);
}

/** Stops the interval AND waits (bounded) for an in-flight sweep to finish,
 *  so a settlement transaction is never cut off by DB pool shutdown. */
export async function stopFreeKicksSweeper(): Promise<void> {
  stopTimer?.();
  stopTimer = null;
  const deadline = Date.now() + 5_000;
  while (inFlight && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
