import { squadSpinService } from './squad-spin.service.js';
import { startSweepInterval } from '../../core/sweep-interval.js';
import { logger } from '../../core/logger.js';

/** Settles runs whose spin or decision deadline passed while the client was away. SKIP LOCKED keeps replicas and live players from fighting. */
const SWEEP_INTERVAL_MS = 15_000;
let stopTimer: (() => void) | null = null;
let inFlight: Promise<void> | null = null;

export function startSquadSpinSweeper(): void {
  if (stopTimer) return;
  stopTimer = startSweepInterval(() => {
    if (inFlight) return;
    inFlight = squadSpinService.sweepExpiredRounds()
      .then(({ settled }) => { if (settled > 0) logger.info({ settled }, 'squad-spin sweep settled expired rounds'); })
      .catch((error) => logger.error({ error }, 'squad-spin sweep failed'))
      .finally(() => { inFlight = null; });
  }, SWEEP_INTERVAL_MS);
}

export async function stopSquadSpinSweeper(): Promise<void> {
  stopTimer?.();
  stopTimer = null;
  await inFlight;
}
