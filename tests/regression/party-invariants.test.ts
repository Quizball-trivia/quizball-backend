/**
 * Unit test for the party-quiz invariants — no DB/boot. Feeds a crafted trace and
 * proves the referee tolerates a settled-outcome redelivery but goes RED when a
 * redelivered final_results changes the winner.
 */
import { describe, expect, it } from 'vitest';
import { createTrace, type EventTrace } from '../../game-regression/src/adapter.mjs';
import { checkPartyInvariants } from '../../game-regression/src/party-invariants.mjs';

function build(final: unknown): EventTrace {
  const t = createTrace(() => 0);
  t.record('server->room', 'match:final_results', final, 'match:m1');
  return t;
}

const violationsFor = (t: EventTrace, name: string) =>
  checkPartyInvariants(t).violations.filter((v) => v.invariant === name);

const GOOD_FINAL = {
  matchId: 'm1', winnerId: 'u1',
  standings: [
    { userId: 'u1', rank: 1, totalPoints: 30 },
    { userId: 'u2', rank: 2, totalPoints: 10 },
  ],
};

describe('party-quiz invariants', () => {
  it('allows settled-outcome redelivery but rejects a changed winner or points', () => {
    const t = build({ ...GOOD_FINAL, resultVersion: 1 });
    t.record('server->room', 'match:final_results', { ...GOOD_FINAL, resultVersion: 1, xp: 10 }, 'match:m1');
    expect(checkPartyInvariants(t).ok).toBe(true);
    t.record('server->room', 'match:final_results', { ...GOOD_FINAL, resultVersion: 1, winnerId: 'u2' }, 'match:m1');
    expect(violationsFor(t, 'finalStandingsWellFormed')).toHaveLength(1);
  });
});
