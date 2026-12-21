import { config } from '../../core/config.js';
import type { TransactionSql } from '../../db/index.js';
import { buildChallengeQuiz, cellCriteria } from './football-grid-challenge.js';
import { footballGridRepo } from './football-grid.repo.js';
import type { FootballGridResolutionOutcome, FootballGridState } from './football-grid.types.js';

/**
 * "Prove it": whether a right answer could be challenged at all, i.e. a quiz can be built about the footballer. Asked
 * only while the trial is on, for players' and bots' answers alike, so the winning-answer window is never offered for
 * nothing.
 */
export async function challengeQuizPossible(
  tx: TransactionSql,
  board: FootballGridState['board'],
  cellIndex: number,
  resolution: { outcome: FootballGridResolutionOutcome; playerId: string | null },
): Promise<boolean> {
  if (!config.FOOTBALL_GRID_CHALLENGE_ENABLED || resolution.outcome !== 'correct' || !resolution.playerId) return true;
  const subject = await footballGridRepo.getChallengeSubjectInTx(tx, resolution.playerId);
  return Boolean(subject && buildChallengeQuiz(subject, cellCriteria(board, cellIndex)));
}
