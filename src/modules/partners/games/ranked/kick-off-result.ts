/** What a finished Kick Off match means for Freecroco's points: each side's tally and how the match ended (contract
 *  §7.1). Pure; the settlement feeds it the match as stored. */

import { categoryTally, settleOpenQuestion, type ZoneMatchState } from '../../../room/games/zone-match/zone-match.engine.js';
import { shootoutGoals } from '../../../room/games/zone-match/engine/zoneMatch.shootout.js';
import type { PartnerRankedCause } from './ranked-entries.js';
import type { RankedSideTally } from './ranked-points.js';

export interface KickOffSeat {
  userId: string;
  /** Null for a player the match started without. */
  seat: number | null;
  isBot?: boolean;
}

/** Leaving before this many questions are settled cancels the match ("during the first two questions"). */
export const EARLY_LEAVE_QUESTIONS = 2;

/** `state` is null for a match that never started. */
export function kickOffTallies(state: ZoneMatchState | null, seats: readonly KickOffSeat[]): RankedSideTally[] {
  const shootout = state?.match.shootout ?? null;
  const penalties = shootout ? shootoutGoals(shootout.kicks) : { player: 0, opponent: 0 };
  // A shootout settled by points, time or the coin has level penalty goals, and still has a winner.
  if (shootout?.winner && penalties.player === penalties.opponent) penalties[shootout.winner] += 1;
  // (A match called off leaves its open question unsettled; what was locked in on it still counts.)
  const answers = state ? categoryTally(state.phase === 'cancelled' ? settleOpenQuestion(state) : state) : [];
  return seats.map(({ userId, seat }) => {
    if (!state || seat === null) return { userId, goals: 0, penaltyGoals: 0, correctAnswers: 0 };
    const side = seat === 0 ? 'player' : 'opponent';
    return {
      userId,
      goals: state.match.score[side],
      penaltyGoals: penalties[side],
      correctAnswers: answers.reduce((n, row) => (row.seat === seat ? n + row.correct : n), 0),
    };
  });
}

/** How a match that ran ended, by its final state. A match that ended at its ready gate has none: its caller knows. */
export function kickOffCause(state: ZoneMatchState | null, seats: readonly KickOffSeat[]): PartnerRankedCause {
  if (!state) return { kind: 'pre_match_abort' };
  // Called off: nobody was left to play it, or both had gone silent. A computer player never does either, unless our
  // server stopped playing it, and nobody wins from that.
  if (state.phase === 'cancelled') return { kind: seats.some((s) => s.isBot) ? 'server_failure' : 'both_dropped' };
  if (state.phase !== 'over' || !state.end) return { kind: 'server_failure' };
  if (state.end.loser === null) return { kind: 'natural' };
  const leaver = seats.find((s) => s.seat === state.end!.loser);
  if (!leaver || leaver.isBot) return { kind: 'server_failure' };
  // Silent while the other player was away as well: both had dropped out, and the one who is further gone does not win.
  if (state.end.reason === 'idle' && state.status[state.end.loser === 0 ? 1 : 0] !== 'in') return { kind: 'both_dropped' };
  // `faced` also counts the question the leaver had just answered and walked away from; `windows` only settled ones.
  const settled = state.feats?.windows ?? state.faced;
  const early = settled !== undefined && settled < EARLY_LEAVE_QUESTIONS;
  return { kind: early ? 'early_leave' : 'left', leaverUserId: leaver.userId };
}
