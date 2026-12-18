import { startSweepInterval } from '../../../../core/sweep-interval.js';
import { logger } from '../../../../core/logger.js';
import { partnerCardDetectiveService } from './cd-partner.service.js';

const SWEEP_INTERVAL_MS = 30_000;

let stopTimer: (() => void) | null = null;
let inFlight: Promise<void> | null = null;

/** Settles Freecroco Card Detective plays left idle (every replica; settlement is row-locked and once-only). */
export function startPartnerCardDetectiveSweeper(): void {
  if (stopTimer) return;
  stopTimer = startSweepInterval(() => {
    if (inFlight) return;
    inFlight = partnerCardDetectiveService
      .sweepIdle()
      .then((settled) => {
        if (settled > 0) logger.info({ settled }, 'partner card-detective sweeper settled idle plays');
      })
      .catch((error) => logger.error({ err: error }, 'partner card-detective sweeper failed'))
      .finally(() => {
        inFlight = null;
      });
  }, SWEEP_INTERVAL_MS);
}

export async function stopPartnerCardDetectiveSweeper(): Promise<void> {
  stopTimer?.();
  stopTimer = null;
  await inFlight;
}
