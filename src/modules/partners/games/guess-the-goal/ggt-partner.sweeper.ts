import { startSweepInterval } from '../../../../core/sweep-interval.js';
import { logger } from '../../../../core/logger.js';
import { partnerGuessTheGoalService } from './ggt-partner.service.js';

const SWEEP_INTERVAL_MS = 10_000;

let stopTimer: (() => void) | null = null;
let inFlight: Promise<void> | null = null;

/** Settles Freecroco Guess the Goal plays left at a deadline (every replica; settlement is row-locked and once-only). */
export function startPartnerGuessTheGoalSweeper(): void {
  if (stopTimer) return;
  stopTimer = startSweepInterval(() => {
    if (inFlight) return;
    inFlight = partnerGuessTheGoalService
      .sweepOverdue()
      .then((settled) => {
        if (settled > 0) logger.info({ settled }, 'partner guess-the-goal sweeper settled plays');
      })
      .catch((error) => logger.error({ err: error }, 'partner guess-the-goal sweeper failed'))
      .finally(() => {
        inFlight = null;
      });
  }, SWEEP_INTERVAL_MS);
}

export async function stopPartnerGuessTheGoalSweeper(): Promise<void> {
  stopTimer?.();
  stopTimer = null;
  await inFlight;
}
