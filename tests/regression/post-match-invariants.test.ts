/**
 * Unit test for the post-match TRACE invariant winnerMatchesResults. No DB/boot —
 * it feeds a crafted trace to the referee and proves it goes RED when the declared
 * winner is not among the players.
 */
import { describe, expect, it } from 'vitest';
import { createTrace, type EventTrace } from '../../game-regression/src/adapter.mjs';
import { checkInvariants } from '../../game-regression/src/invariants.mjs';

function traceWith(finalResults: unknown[], extra: (t: EventTrace) => void = () => {}): EventTrace {
  const t = createTrace(() => 0);
  // A minimal "completed" backbone so terminalStateReached is satisfied.
  t.record('server->room', 'match:state', { phase: 'COMPLETED' }, 'match:m1');
  extra(t);
  for (const payload of finalResults) {
    t.record('server->room', 'match:final_results', payload, 'match:m1');
  }
  return t;
}

const GOOD = {
  matchId: 'm1',
  winnerId: 'u1',
  players: {
    u1: { totalPoints: 30, correctAnswers: 5 },
    u2: { totalPoints: 10, correctAnswers: 2 },
  },
  durationMs: 60_000,
  resultVersion: 123,
  winnerDecisionMethod: 'total_points',
};

const violationsFor = (t: EventTrace, name: string) =>
  checkInvariants(t).violations.filter((v) => v.invariant === name);

describe('post-match trace invariants', () => {
  it('winnerMatchesResults RED: winnerId not among players', () => {
    const t = traceWith([{ ...GOOD, winnerId: 'ghost' }]);
    expect(violationsFor(t, 'winnerMatchesResults').length).toBeGreaterThan(0);
  });
});
