import { startSweepInterval } from '../../../../core/sweep-interval.js';
import { logger } from '../../../../core/logger.js';
import { partnerFakeFactService } from './fake-fact.service.js';

const SWEEP_INTERVAL_MS = 10_000;

let stopTimer: (() => void) | null = null;
let inFlight: Promise<void> | null = null;

/** Settles Freecroco Fake Fact plays left at a deadline (every replica; settlement is row-locked and once-only). */
export function startPartnerFakeFactSweeper(): void {
  if (stopTimer) return;
  stopTimer = startSweepInterval(() => {
    if (inFlight) return;
    inFlight = partnerFakeFactService
      .sweepOverdue()
      .then((settled) => {
        if (settled > 0) logger.info({ settled }, 'partner fake-fact sweeper settled plays');
      })
      .catch((error) => logger.error({ err: error }, 'partner fake-fact sweeper failed'))
      .finally(() => {
        inFlight = null;
      });
  }, SWEEP_INTERVAL_MS);
}

export async function stopPartnerFakeFactSweeper(): Promise<void> {
  stopTimer?.();
  stopTimer = null;
  await inFlight;
}
