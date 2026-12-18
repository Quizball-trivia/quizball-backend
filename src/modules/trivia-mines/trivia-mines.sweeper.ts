import { triviaMinesService } from './trivia-mines.service.js';
import { startSweepInterval } from '../../core/sweep-interval.js';
import { logger } from '../../core/logger.js';

/** Auto-settles abandoned rounds (banks pots with picks, refunds untouched boards). SKIP LOCKED keeps replicas and live players from fighting. */
const SWEEP_INTERVAL_MS = 15_000;
let stopTimer: (() => void) | null = null;
let inFlight: Promise<void> | null = null;

export function startTriviaMinesSweeper(): void {
  if (stopTimer) return;
  stopTimer = startSweepInterval(() => {
    if (inFlight) return;
    inFlight = triviaMinesService.sweepStaleRounds()
      .then(({ settled }) => { if (settled > 0) logger.info({ settled }, 'trivia-mines sweep settled stale rounds'); })
      .catch((error) => logger.error({ error }, 'trivia-mines sweep failed'))
      .finally(() => { inFlight = null; });
  }, SWEEP_INTERVAL_MS);
}

export async function stopTriviaMinesSweeper(): Promise<void> {
  stopTimer?.();
  stopTimer = null;
  await inFlight;
}
