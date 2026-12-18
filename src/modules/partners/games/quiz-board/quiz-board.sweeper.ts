import { startSweepInterval } from '../../../../core/sweep-interval.js';
import { logger } from '../../../../core/logger.js';
import { sweepQuizBoards } from './quiz-board.service.js';

/** Ends boards whose player went away (pick idle, unanswered questions) and boards whose play a block cancelled.
 *  SKIP LOCKED keeps replicas and live requests from fighting over a board. */
const SWEEP_INTERVAL_MS = 10_000;
let stopTimer: (() => void) | null = null;
let inFlight: Promise<void> | null = null;

export function startQuizBoardSweeper(): void {
  if (stopTimer) return;
  stopTimer = startSweepInterval(() => {
    if (inFlight) return;
    inFlight = sweepQuizBoards()
      .then((finished) => {
        if (finished > 0) logger.info({ finished }, 'partner quiz-board sweep finished abandoned boards');
      })
      .catch((error) => logger.error({ err: error }, 'partner quiz-board sweep failed'))
      .finally(() => {
        inFlight = null;
      });
  }, SWEEP_INTERVAL_MS);
}

export async function stopQuizBoardSweeper(): Promise<void> {
  stopTimer?.();
  stopTimer = null;
  await inFlight;
}
