import { describe, expect, it } from 'vitest';
import {
  applyCommand, seatsChanged, standings, startMatch, tick, winnerOf, zoneMatchPackSchema, type ZoneMatchContent, type ZoneMatchState,
} from '../../src/modules/room/games/zone-match/zone-match.engine.js';
import { zoneMatchRoomEngine } from '../../src/modules/room/games/zone-match/zone-match.room.js';
import { LATE_ANSWER_MS } from '../../src/modules/room/games/zone-match/engine/zoneMatch.machine.js';
import { MATCH_ROUNDS } from '../../src/modules/room/games/zone-match/engine/zoneMatch.rules.js';
import { outcomeFromRoom } from '../../src/modules/rank/rank.outcome.js';

// Invented content only (the repo is public).
const text = (t: string) => ({ en: t });
const categories = Array.from({ length: 12 }, (_, i) => ({ id: `cat${i}`, name: text(`Category ${i}`), imageUrl: null, icon: null }));
const mcqs = categories.flatMap((c) =>
  Array.from({ length: 10 }, (_, n) => ({ id: `${c.id}-q${n}`, categoryId: c.id, prompt: text(`Made-up ${n} of ${c.id}`), options: [text('a'), text('b'), text('c'), text('d')], correctIndex: n % 4 })));
const content: ZoneMatchContent = zoneMatchPackSchema.parse({
  seed: 4242, categories, mcqs, fallback: mcqs.slice(0, 20).map((q) => q.id),
  numerics: Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, prompt: text(`Invented number ${i}?`), unit: text('units'), value: 10 + i * 7, step: 1, precision: 0 })),
  rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
});

const admission = { seats: [{ userId: 'a', kind: 'user', mmr: 1200 }, { userId: 'b', kind: 'user', mmr: 1200 }] } as Parameters<typeof outcomeFromRoom>[0];
const rows = [{ user_id: 'a', seat: 0, admitted: true }, { user_id: 'b', seat: 1, admitted: true }];
function outcome(s: ZoneMatchState) {
  const status = zoneMatchRoomEngine.terminal(s);
  if (!status) return 'still open';
  const result = { reason: status === 'completed' ? 'score' : 'cancelled', standings: standings(s).map((r) => ({ ...r, userId: r.seat === 0 ? 'a' : 'b', withdrawn: s.status[r.seat] === 'withdrawn' })) };
  return outcomeFromRoom(admission, { status, state: s, result: result as never }, rows, zoneMatchRoomEngine.forfeited!(s));
}
/** The clock alone, to the end of the celebration. */
function playOut(s: ZoneMatchState): ZoneMatchState {
  for (let i = 0; i < 20 && s.phase === 'match'; i += 1) s = tick(s, content, s.deadline);
  return s;
}
const change = (s: ZoneMatchState, seat: number, what: 'away' | 'leave' | 'back') => seatsChanged(s, [{ seat, change: what }]);

describe('both players of a Kick Off match gone', () => {
  it('neither wins: the one whose window closes last is not handed the match', () => {
    let s = startMatch(2, content, 0);
    s = change(change(s, 0, 'away'), 1, 'away');
    s = change(s, 0, 'leave');
    expect(outcome(s)).toBe('still open');
    s = change(s, 1, 'leave');
    expect(outcome(s)).toEqual({ kind: 'no_contest', cause: 'both_left' });
  });

  it('the one who comes back in time wins', () => {
    let s = startMatch(2, content, 0);
    s = change(change(s, 0, 'away'), 1, 'away');
    s = change(change(s, 0, 'leave'), 1, 'back');
    expect(winnerOf(s)).toBe(1);
    expect(outcome(s)).toMatchObject({ kind: 'result', cause: 'forfeit' });
  });

  /** Every clock firing for four minutes, as the scheduler would. */
  function runClock(s: ZoneMatchState, forMs = 240_000): ZoneMatchState {
    const until = s.deadline + forMs;
    for (let i = 0; i < 2_000 && s.phase === 'match' && s.deadline <= until; i += 1) s = tick(s, content, s.deadline);
    return s;
  }

  it('the clock does not play the match to its end while nobody is here', () => {
    let s = tick(startMatch(2, content, 0), content, 60_000);
    expect(s.phase).toBe('match');
    s = { ...s, match: { ...s.match, score: { player: 2, opponent: 0 }, round: MATCH_ROUNDS - 1 } };
    s = change(change(change(s, 0, 'away'), 1, 'away'), 0, 'leave');
    s = runClock(s);
    expect(outcome(s)).toBe('still open');
    expect(s.match.round).toBe(MATCH_ROUNDS - 1);
    // Back in time against a rival who has gone: a win, whatever the score was.
    expect(winnerOf(change(s, 1, 'back'))).toBe(1);
    expect(outcome(change(s, 1, 'leave'))).toEqual({ kind: 'no_contest', cause: 'both_left' });
  });

  it('goes on with a full window once one of them is back, and runs as ever while one stays', () => {
    let s = tick(startMatch(2, content, 0), content, 60_000);
    const before = s.match;
    s = runClock(change(change(s, 0, 'away'), 1, 'away'));
    expect({ stage: s.match.stage, round: s.match.round, step: s.match.battleStep }).toEqual({ stage: before.stage, round: before.round, step: before.battleStep });
    const resumed = tick(change(s, 0, 'back'), content, s.deadline);
    expect(resumed.match).not.toEqual(s.match);
    const oneHere = runClock(change(tick(startMatch(2, content, 0), content, 60_000), 0, 'away'));
    expect(oneHere.match.stage).not.toBe(before.stage);
  });

  it('whoever comes back after a long absence of both has the whole window, not what is left of the last one', () => {
    let s = tick(startMatch(2, content, 0), content, 60_000);
    while (s.match.battleStep !== 'mcq' || !s.match.mcq) s = tick(s, content, s.deadline);
    const asked = s.deadline;
    const back = (from: ZoneMatchState, at: number) => seatsChanged(from, [{ seat: 0, change: 'back' }], at);
    s = change(change(s, 0, 'away'), 1, 'away');
    // Back before the question had run out: it simply goes on.
    expect(back(s, asked - 100).deadline).toBe(asked);
    s = tick(s, content, asked);
    const window = s.deadline - asked;
    const at = s.deadline - 100;
    const resumed = back(s, at);
    expect([resumed.match.mcq!.deadline - at, resumed.deadline - at]).toEqual([window - LATE_ANSWER_MS, window]);
    // From here on the clock runs: a second drop and return gains nothing.
    expect(back(change(resumed, 0, 'away'), at + 1_000).deadline).toBe(resumed.deadline);
    expect(seatsChanged(resumed, [{ seat: 1, change: 'back' }], at + 1_000).deadline).toBe(resumed.deadline);
  });

  it('a rival who is here wins at once, as before', () => {
    const s = change(change(startMatch(2, content, 0), 0, 'away'), 0, 'leave');
    expect(winnerOf(s)).toBe(1);
  });
});

describe('leaving once the last goal has decided the match', () => {
  const lastGoal = (score: { player: number; opponent: number }, roundOver = true): ZoneMatchState => {
    const s = startMatch(2, content, 0);
    return { ...s, phase: 'match', match: { ...s.match, stage: 'play', battleStep: 'outcome', advanceAt: s.deadline, round: MATCH_ROUNDS - 1, score, outcome: { roundOver } as never } };
  };

  it('keeps the score: the winner still wins, and it is not a forfeit', () => {
    const s = playOut(change(lastGoal({ player: 3, opponent: 2 }), 0, 'leave'));
    expect(winnerOf(s)).toBe(0);
    expect(s.end).toEqual({ reason: 'score', loser: null });
    expect(outcome(s)).toMatchObject({ kind: 'result', cause: 'score' });
    // The profile counts a withdrawn seat as a loss.
    expect(s.status).not.toContain('withdrawn');
  });

  it('the loser leaving there lost on the score', () => {
    const s = playOut(change(lastGoal({ player: 3, opponent: 2 }), 1, 'leave'));
    expect(winnerOf(s)).toBe(0);
    expect(s.end?.reason).toBe('score');
  });

  it('a won shootout is decided too', () => {
    const base = lastGoal({ player: 2, opponent: 2 });
    const s = playOut(change({ ...base, match: { ...base.match, stage: 'shootout', shootout: { opener: 'player', kicks: [], step: 'kick', winner: 'opponent', goal: 'left' } } }, 1, 'leave'));
    expect(winnerOf(s)).toBe(1);
    expect(s.end?.reason).toBe('score');
  });

  it('both leaving there keeps the score as well', () => {
    const s = change(change(lastGoal({ player: 3, opponent: 2 }), 1, 'leave'), 0, 'leave');
    expect(winnerOf(s)).toBe(0);
    expect(outcome(s)).toMatchObject({ kind: 'result', cause: 'score' });
  });

  it('a winner who sits and watches the celebration does not lose it for being idle', () => {
    const s = lastGoal({ player: 3, opponent: 2 });
    const over = playOut({ ...s, lastMoveAt: [s.deadline - 200_000, s.deadline] });
    expect(winnerOf(over)).toBe(0);
    expect(over.end).toEqual({ reason: 'score', loser: null });
    const level = lastGoal({ player: 2, opponent: 2 }, false);
    expect(playOut({ ...level, lastMoveAt: [level.deadline - 200_000, level.deadline] }).end).toEqual({ reason: 'idle', loser: 0 });
  });

  it('level, or with the attack still going, leaving is a forfeit', () => {
    expect(change(lastGoal({ player: 2, opponent: 2 }), 0, 'leave').end).toEqual({ reason: 'left', loser: 0 });
    expect(change(lastGoal({ player: 3, opponent: 2 }, false), 0, 'leave').end).toEqual({ reason: 'left', loser: 0 });
  });
});

it('nobody can answer for a seat that is gone while the other is awaited', () => {
  let s = startMatch(2, content, 0);
  s = change(change(change(s, 0, 'away'), 1, 'away'), 0, 'leave');
  expect(applyCommand(s, content, 0, { type: 'loadout', cards: [] }, 1).error).toBe('withdrawn');
});
