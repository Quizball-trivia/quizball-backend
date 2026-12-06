import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { parseBotModelParams } from '../../src/modules/bots/calibration/params-schema.js';
import { simulateLiveShapedFixture } from '../../scripts/bot-burnin/live-shape.js';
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
    // Each goal came in a round the other side got wrong (a shootout's answers include the kicks).
    expect(w.goals).toBeLessThanOrEqual(rounds - l.correctAnswers);
    expect(l.goals).toBeLessThanOrEqual(rounds - w.correctAnswers);
    // The points must be able to move possession for exactly these goals (2x streak, half-time and end resets).
    const halves = rounds > 6 ? 2 : 1;
    for (const [x, y] of [[w, l], [l, w]] as const) {
      expect(x.totalPoints - 2 * y.totalPoints).toBeLessThan(299 * x.goals - 100 * y.goals + 100 * halves);
      expect(2 * x.totalPoints - y.totalPoints).toBeGreaterThan(100 * x.goals - 299 * y.goals - 100 * halves);
    }
  }
  for (const s of [w, l]) {
    expect(s.goals).toBeLessThanOrEqual(s.correctAnswers);
    expect(s.correctAnswers).toBeGreaterThanOrEqual(0);
    expect(s.correctAnswers).toBeLessThanOrEqual(asked);
    // 10 to 100 points per correct answer, by speed; nothing for goals.
    expect(s.totalPoints % 10).toBe(0);
    expect(s.totalPoints).toBeGreaterThanOrEqual(s.correctAnswers * 10);
    expect(s.totalPoints).toBeLessThanOrEqual(s.correctAnswers * 100);
    // Each goal took a 100-point possession swing from this side's own answers.
    expect(s.totalPoints).toBeGreaterThanOrEqual(s.goals * 100);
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
