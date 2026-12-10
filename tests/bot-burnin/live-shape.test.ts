import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { parseBotModelParams } from '../../src/modules/bots/calibration/params-schema.js';
import type { PossessionStatePayload } from '../../src/modules/matches/matches.service.js';
import { applyDeltaAndGoalCheck, penaltyWinnerSeat, resolveSpeedStreak } from '../../src/realtime/possession-resolution.js';
import { kickOff, resolveRound, simulateLiveShapedFixture } from '../../scripts/bot-burnin/live-shape.js';
import { makeRng } from '../../scripts/bot-burnin/rng.js';
import { winProbability } from '../../scripts/bot-burnin/simulator.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const params = parseBotModelParams(JSON.parse(readFileSync(path.join(here, 'fixtures/params.json'), 'utf8')));

function sample(n: number, seed: number) {
  const rng = makeRng(seed);
  return Array.from({ length: n }, () => {
    const a = (rng.next() - 0.5) * 2;
    const b = (rng.next() - 0.5) * 2;
    const winnerIsA = rng.bernoulli(winProbability(a, b, params));
    return simulateLiveShapedFixture(a, b, params, rng, winnerIsA);
  });
}

type Fixture = ReturnType<typeof simulateLiveShapedFixture>;

type Seat = 1 | 2;
type LiveState = { diff: number; holder: Seat | null; candidate: Seat | null; count: number };
const LIVE_KICK_OFF: LiveState = { diff: 0, holder: null, candidate: null, count: 0 };

/** One regular round through the live resolver's own functions. */
function liveRound(st: LiveState, base1: number, base2: number): LiveState & { goal: Seat | null } {
  const state = { possessionDiff: st.diff, goals: { seat1: 0, seat2: 0 }, kickOffSeat: 1 } as unknown as PossessionStatePayload;
  const { goalScoredBySeat } = applyDeltaAndGoalCheck(state, base1 * (st.holder === 1 ? 2 : 1), base2 * (st.holder === 2 ? 2 : 1));
  const streak = resolveSpeedStreak({
    previousHolderSeat: st.holder, previousCandidateSeat: st.candidate, previousCandidateCount: st.count,
    seat1: { basePoints: base1 }, seat2: { basePoints: base2 }, goalScoredBySeat,
  });
  return {
    diff: state.possessionDiff, holder: streak.nextHolderSeat, candidate: streak.nextCandidateSeat,
    count: streak.nextCandidateCount, goal: goalScoredBySeat,
  };
}

/**
 * Whether some order of these kicks (seat 1 first, alternating) ends the shootout exactly at the last one, as the live
 * penaltyWinnerSeat decides it, with these goals.
 */
function shootoutClinches(kicks: number, goals1: number, goals2: number): boolean {
  const decided = (p1: number, p2: number, k1: number, k2: number) => penaltyWinnerSeat({
    penaltyGoals: { seat1: p1, seat2: p2 }, penalty: { kicksTaken: { seat1: k1, seat2: k2 }, suddenDeath: false },
  } as unknown as PossessionStatePayload);
  for (let mask = 0; mask < 1 << kicks; mask++) {
    let [p1, p2, k1, k2] = [0, 0, 0, 0];
    let endedAt = -1;
    for (let i = 0; i < kicks && endedAt < 0; i++) {
      const goal = (mask >> i) & 1;
      if (i % 2 === 0) { k1++; p1 += goal; } else { k2++; p2 += goal; }
      if (decided(p1, p2, k1, k2) !== null) endedAt = i;
    }
    if (endedAt === kicks - 1 && p1 === goals1 && p2 === goals2) return true;
  }
  return false;
}

type Side = { correct: number; points: number; goals: number };

/**
 * Whether any order of rounds and answer speeds (10-100 points per correct answer) plays to exactly these totals under
 * the live rules, without a last attack: an exhaustive search, for short matches.
 */
function realizable(rounds: number, w: Side, l: Side): boolean {
  const seen = new Set<string>();
  const go = (r: number, st: LiveState, cW: number, cL: number, pW: number, pL: number, gW: number, gL: number): boolean => {
    if (gW > w.goals || gL > l.goals) return false;
    if (r === rounds) return cW === 0 && cL === 0 && pW === 0 && pL === 0 && gW === w.goals && gL === l.goals;
    const left = rounds - r;
    if (cW > left || cL > left || pW < 10 * cW || pW > 100 * cW || pL < 10 * cL || pL > 100 * cL) return false;
    const key = JSON.stringify([r, st, cW, cL, pW, pL, gW, gL]);
    if (seen.has(key)) return false;
    seen.add(key);
    const from = r === 6 ? LIVE_KICK_OFF : st;
    // Question types by slot of the half: speed-scored multiple choice, then put-in-order (100), then a clue chain.
    const values = r % 6 === 4 ? [100] : r % 6 === 5 ? [20, 40, 60, 80, 100] : Array.from({ length: 10 }, (_, i) => 10 * (i + 1));
    const options = (c: number) => [0, ...(c > 0 ? values : [])];
    for (const a of options(cW)) {
      for (const b of options(cL)) {
        const next = liveRound(from, a, b);
        const lastAttack = (r + 1) % 6 === 0 && ((next.diff >= 50 && a > 0 && b === 0) || (next.diff <= -50 && b > 0 && a === 0));
        if (lastAttack) continue;
        if (go(r + 1, next, cW - (a > 0 ? 1 : 0), cL - (b > 0 ? 1 : 0), pW - a, pL - b,
          gW + (next.goal === 1 ? 1 : 0), gL + (next.goal === 2 ? 1 : 0))) return true;
      }
    }
    return false;
  };
  return go(0, LIVE_KICK_OFF, w.correct, l.correct, w.points, l.points, 0, 0);
}

/** What a real ranked match could have produced: the result, the answers and the points behind it. */
function expectRealizable(f: Fixture) {
  const [w, l] = f.winnerIsA ? [f.scoreA, f.scoreB] : [f.scoreB, f.scoreA];
  if (f.decision === 'goals') {
    expect(w.goals).toBeGreaterThan(l.goals);
    expect(w.penaltyGoals + l.penaltyGoals).toBe(0);
  } else if (f.decision === 'forfeit') {
    // The loser quit after round 2 or later (earlier is a no-contest live); answers only from questions asked.
    expect(w.penaltyGoals + l.penaltyGoals).toBe(0);
    expect(f.questionsPlayed).toBeGreaterThanOrEqual(2);
    expect(f.questionsPlayed).toBeLessThanOrEqual(12);
  } else {
    expect(w.goals).toBe(l.goals);
    expect(w.penaltyGoals).toBeGreaterThan(l.penaltyGoals);
    // 3-0 clinches after six kicks at the earliest, five each at most; both players answer every kick, and every
    // scored kick is a correct answer. Live shootouts end at question index 18-22 (plus last-attack rounds).
    expect(w.penaltyGoals).toBeLessThanOrEqual(5);
    expect(f.questionsPlayed).toBeGreaterThanOrEqual(12 + 6);
    expect(f.questionsPlayed).toBeLessThanOrEqual(12 + 10);
    expect(w.correctAnswers).toBeGreaterThanOrEqual(w.penaltyGoals);
  }
  if (f.decision === 'goals') expect(f.questionsPlayed).toBeUndefined();
  const asked = f.questionsPlayed ?? 12;
  const rounds = Math.min(asked, 12);
  // A round scores at most one goal between both sides, and nobody scores more goals than correct answers.
  expect(w.goals + l.goals).toBeLessThanOrEqual(rounds);
  if (f.decision !== 'penalty_goals') {
    // Shaped like live (99.3% of matches): each goal came in a round the other side got wrong.
    expect(w.goals).toBeLessThanOrEqual(rounds - l.correctAnswers);
    expect(l.goals).toBeLessThanOrEqual(rounds - w.correctAnswers);
  }
  // After question 12 an unequal score is full time; a quit then is only possible from a level match.
  if (f.decision === 'forfeit' && f.questionsPlayed === 12) expect(w.goals).toBe(l.goals);
  if (f.decision === 'penalty_goals') {
    expect(shootoutClinches(f.questionsPlayed! - 12, f.scoreA.penaltyGoals, f.scoreB.penaltyGoals), JSON.stringify(f)).toBe(true);
  }
  for (const s of [w, l]) {
    // A goal needs this side's own points that round, and a penalty goal a correct kick.
    expect(s.goals + s.penaltyGoals).toBeLessThanOrEqual(s.correctAnswers);
    expect(s.correctAnswers).toBeGreaterThanOrEqual(0);
    expect(s.correctAnswers).toBeLessThanOrEqual(asked);
    // 10 to 100 points per correct answer, by speed, clue or order; nothing for goals.
    expect(s.totalPoints % 10).toBe(0);
    expect(s.totalPoints).toBeGreaterThanOrEqual(s.correctAnswers * 10);
    expect(s.totalPoints).toBeLessThanOrEqual(s.correctAnswers * 100);
  }
}

describe('live-shaped fixture', () => {
  const fixtures = sample(6000, 11);

  it('always gives the decided winner the result, consistently', () => {
    for (const f of fixtures) expectRealizable(f);
  });

  it('falls back to a possible scorecard when the winner could not have scored', () => {
    for (const forfeitShare of [0, 1]) {
      const rng = makeRng(7);
      for (let i = 0; i < 20; i++) expectRealizable(simulateLiveShapedFixture(-40, 40, params, rng, true, { forfeitShare }));
    }
  });

  it('plays a round exactly as the live possession resolver does', () => {
    const rng = makeRng(5);
    for (let m = 0; m < 2000; m++) {
      const mine = kickOff();
      let live = LIVE_KICK_OFF;
      for (let r = 0; r < 12; r++) {
        if (r === 6) {
          Object.assign(mine, kickOff());
          live = LIVE_KICK_OFF;
        }
        const pts = () => (rng.bernoulli(0.6) ? 10 * rng.int(1, 10) : 0);
        const [a, b] = [pts(), pts()];
        const goal = resolveRound(mine, [a, b]);
        live = liveRound(live, a, b);
        const seat = (x: 0 | 1 | null) => (x === null ? null : x === 0 ? 1 : 2);
        expect({ diff: mine.diff, holder: seat(mine.holder), candidate: seat(mine.candidate), count: mine.count, goal: seat(goal) })
          .toEqual({ diff: live.diff, holder: live.holder, candidate: live.candidate, count: live.count, goal: live.goal });
      }
    }
  });

  it('only writes short matches some round order could have produced', { timeout: 60_000 }, () => {
    expect(realizable(2, { correct: 2, points: 200, goals: 1 }, { correct: 0, points: 0, goals: 0 })).toBe(false);
    expect(realizable(2, { correct: 2, points: 200, goals: 2 }, { correct: 0, points: 0, goals: 0 })).toBe(true);
    const rng = makeRng(13);
    let checked = 0;
    for (let i = 0; i < 1500; i++) {
      const f = simulateLiveShapedFixture((rng.next() - 0.5) * 2, (rng.next() - 0.5) * 2, params, rng, rng.bernoulli(0.5), { forfeitShare: 1 });
      if ((f.questionsPlayed ?? 12) > 6) continue;
      checked++;
      const side = (s: Fixture['scoreA']) => ({ correct: s.correctAnswers, points: s.totalPoints, goals: s.goals });
      expect(realizable(f.questionsPlayed!, side(f.scoreA), side(f.scoreB)), JSON.stringify(f)).toBe(true);
    }
    expect(checked).toBeGreaterThan(600);
  });

  it('is deterministic for a seed', () => {
    expect(sample(50, 3)).toEqual(sample(50, 3));
  });

  it('looks like live ranked: low scores, frequent clean sheets, shootouts, perfect days', () => {
    const goals = fixtures.filter((f) => f.decision === 'goals');
    const loser = (f: (typeof fixtures)[number]) => (f.winnerIsA ? f.scoreB : f.scoreA);
    const shootoutShare = fixtures.filter((f) => f.decision === 'penalty_goals').length / fixtures.length;
    const forfeitShare = fixtures.filter((f) => f.decision === 'forfeit').length / fixtures.length;
    const cleanShare = goals.filter((f) => loser(f).goals === 0).length / goals.length;
    const perfectShare = fixtures.flatMap((f) => [f.scoreA, f.scoreB]).filter((s) => s.correctAnswers >= 12).length / (2 * fixtures.length);
    const oneNil = goals.filter((f) => Math.max(f.scoreA.goals, f.scoreB.goals) === 1 && loser(f).goals === 0).length / goals.length;
    // Live: 13.6% shootouts and 10.8% forfeits, 70% of goal wins to nil, 9.2% of seats at 12+ correct, 1-0 in 24.7%
    // of goal wins, 11.1% of shootout winners 5+ answers ahead.
    expect(forfeitShare).toBeGreaterThan(0.08);
    expect(forfeitShare).toBeLessThan(0.14);
    expect(shootoutShare).toBeGreaterThan(0.1);
    expect(shootoutShare).toBeLessThan(0.22);
    expect(cleanShare).toBeGreaterThan(0.6);
    expect(cleanShare).toBeLessThan(0.8);
    expect(perfectShare).toBeGreaterThan(0.015);
    expect(oneNil).toBeGreaterThan(0.15);
    expect(oneNil).toBeLessThan(0.35);
    const shootouts = fixtures.filter((f) => f.decision === 'penalty_goals');
    const runaway = shootouts.filter((f) => {
      const [w, l] = f.winnerIsA ? [f.scoreA, f.scoreB] : [f.scoreB, f.scoreA];
      return w.correctAnswers - l.correctAnswers >= 5;
    }).length / shootouts.length;
    expect(runaway).toBeLessThan(0.2);
  });
});
