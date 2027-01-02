import { describe, expect, it } from 'vitest';
import { kickOffCause, kickOffTallies } from '../../../../src/modules/partners/games/ranked/kick-off-result.js';
import { DEFAULT_RANKED_POINTS, rankedPartnerResult, type RankedSideTally, type RankedTerminalCause } from '../../../../src/modules/partners/games/ranked/ranked-points.js';

const seats = [{ userId: 'a', seat: 0 }, { userId: 'b', seat: 1 }];
type Side = 'player' | 'opponent';
type State = Parameters<typeof kickOffTallies>[0];

const state = (o: {
  score?: [number, number]; phase?: string; end?: { reason: string; loser: number | null } | null; kicks?: Array<[Side, string]>; winner?: Side | null;
  tally?: Record<string, [number, number, number, number]>; windows?: number; faced?: number; status?: string[];
} = {}): State => ({
  phase: o.phase ?? 'over',
  status: o.status ?? ['in', 'in'],
  end: o.end === undefined ? { reason: 'score', loser: null } : o.end,
  match: {
    score: { player: o.score?.[0] ?? 0, opponent: o.score?.[1] ?? 0 },
    shootout: o.kicks ? { kicks: o.kicks.map(([shooter, result]) => ({ shooter, result })), winner: o.winner ?? null } : null,
  },
  tally: o.tally ?? {},
  ...(o.faced === undefined ? {} : { faced: o.faced }),
  ...(o.windows === undefined ? {} : { feats: { windows: o.windows } }),
}) as unknown as State;

const points = (s: State) => {
  const r = rankedPartnerResult(kickOffTallies(s, seats) as [RankedSideTally, RankedSideTally], kickOffCause(s, seats) as RankedTerminalCause, DEFAULT_RANKED_POINTS);
  return [r.get('a'), r.get('b')];
};

describe('Kick Off result as Freecroco points', () => {
  it('a match won on goals pays by the margin', () => {
    expect(points(state({ score: [3, 1] }))).toEqual([{ kind: 'score', score: 150, outcome: 'win' }, { kind: 'score', score: 40, outcome: 'loss' }]);
    expect(points(state({ score: [0, 7] }))).toEqual([{ kind: 'score', score: 0, outcome: 'loss' }, { kind: 'score', score: 500, outcome: 'win' }]);
  });

  it('a shootout pays its winner, also when points, time or the coin settled it with level kicks', () => {
    const won = [{ kind: 'score', score: 50, outcome: 'loss' }, { kind: 'score', score: 100, outcome: 'win' }];
    expect(points(state({ score: [2, 2], kicks: [['player', 'saved'], ['opponent', 'goal']], winner: 'opponent' }))).toEqual(won);
    expect(points(state({ score: [2, 2], kicks: [['player', 'goal'], ['opponent', 'goal']], winner: 'opponent' }))).toEqual(won);
  });

  it('leaving (or 150 s of silence) before two questions are settled cancels the match; later it is a loss', () => {
    for (const reason of ['left', 'idle']) {
      // (The question the leaver answered and left open is counted in `faced`, not in `windows`.)
      expect(kickOffCause(state({ end: { reason, loser: 1 }, windows: 1, faced: 2 }), seats)).toEqual({ kind: 'early_leave', leaverUserId: 'b' });
      expect(kickOffCause(state({ end: { reason, loser: 0 }, windows: 2, faced: 2 }), seats)).toEqual({ kind: 'left', leaverUserId: 'a' });
    }
    expect(points(state({ end: { reason: 'left', loser: 1 }, windows: 0 }))).toEqual([{ kind: 'cancel', refund: true }, { kind: 'cancel', refund: false }]);
    expect(points(state({ end: { reason: 'left', loser: 1 }, windows: 9, score: [0, 2] }))).toEqual([{ kind: 'score', score: 100, outcome: 'win' }, { kind: 'score', score: 0, outcome: 'loss' }]);
  });

  it('a computer player that stops playing is our fault: nobody is paid for it', () => {
    const vsBot = [seats[0]!, { ...seats[1]!, isBot: true }];
    expect(kickOffCause(state({ end: { reason: 'idle', loser: 1 }, windows: 9 }), vsBot)).toEqual({ kind: 'server_failure' });
    // Both silent: the computer player had stopped too.
    expect(kickOffCause(state({ phase: 'cancelled', end: { reason: 'idle', loser: null }, score: [1, 0] }), vsBot)).toEqual({ kind: 'server_failure' });
    expect(kickOffCause(state({ end: { reason: 'left', loser: 0 }, windows: 9 }), vsBot)).toEqual({ kind: 'left', leaverUserId: 'a' });
  });

  it('silent while the other was away: both dropped out, nobody wins by being gone', () => {
    expect(points(state({ end: { reason: 'idle', loser: 0 }, status: ['in', 'away'], windows: 9, score: [1, 0] }))).toEqual([{ kind: 'score', score: 100, outcome: 'win' }, { kind: 'score', score: 50, outcome: 'loss' }]);
  });

  it('a match called off with nobody left is decided by what was played', () => {
    const off = { phase: 'cancelled', end: null };
    expect(points(state({ ...off, score: [2, 0] }))[0]).toMatchObject({ score: 150 });
    expect(points(state({ ...off, tally: { x: [3, 2, 3, 1] } }))).toEqual([{ kind: 'score', score: 100, outcome: 'win' }, { kind: 'score', score: 50, outcome: 'loss' }]);
    expect(points(state(off))[0]).toEqual({ kind: 'cancel', refund: true });
  });

  it('an answer locked in before both dropped out still decides a level match', () => {
    const open = state({ phase: 'cancelled', end: null }) as unknown as { match: Record<string, unknown> };
    Object.assign(open.match, { battleStep: 'mcq', mcq: { question: { id: 'q', categoryId: 'x', correctIndex: 2 }, answers: { player: 2, opponent: null }, firstMiss: { player: null, opponent: null } } });
    expect(points(open as unknown as State)).toEqual([{ kind: 'score', score: 100, outcome: 'win' }, { kind: 'score', score: 50, outcome: 'loss' }]);
  });

  it('a match that never started, or ended without an end, pays nobody', () => {
    expect(kickOffCause(null, seats)).toEqual({ kind: 'pre_match_abort' });
    expect(kickOffTallies(null, [{ userId: 'a', seat: null }])).toEqual([{ userId: 'a', goals: 0, penaltyGoals: 0, correctAnswers: 0 }]);
    expect(kickOffCause(state({ phase: 'match', end: null }), seats)).toEqual({ kind: 'server_failure' });
  });
});
