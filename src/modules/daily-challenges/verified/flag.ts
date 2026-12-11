import { config } from '../../../core/config.js';
import { isRewardsEnabled } from '../../rewards/rewards.service.js';

/** Season 3: the classic dailies are server-verified attempts (answers stay on the server until a question closes). */
export function verifiedDailies(): boolean {
  return isRewardsEnabled() && config.SEASON3_VERIFIED_DAILIES_ENABLED;
}

/**
 * The question types players may read from the question API while the dailies are verified: the solo flows (Training,
 * the Play quick quiz) read published MCQs; every other type is daily-challenge content whose answers stay server-side.
 */
export const PLAYER_READABLE_QUESTION_TYPES = ['mcq_single'] as const;
