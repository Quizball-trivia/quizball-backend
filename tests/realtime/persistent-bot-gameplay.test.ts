import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBotModelParams, type BotModelParams } from '../../src/modules/bots/calibration/params-schema.js';
import type { ScopeStat } from '../../src/modules/bots/calibration/math.js';
import { logit } from '../../src/modules/bots/calibration/math.js';
import {
  HARD_CEILING_ACCURACY,
  HARD_MIN_ANSWER_TIME_MS,
  HARD_PROB_CAP,
  HARD_SKILL_CAP,
} from '../../src/modules/bots/calibration/hard-clamps.js';
import {
  aggregateCeiling,
  decideClue,
  decideCountdownFoundCount,
  decideMcq,
  decidePutInOrderCorrectCount,
  effectiveProbCap,
  effectiveSkillCap,
  effectiveSkillTheta,
  expectedAggregateAccuracy,
  maxCountdownFoundForCeiling,
  maxPutInOrderMatchedForCeiling,
  resolveQuestionStats,
  sampleAnswerTimeMs,
  solveThetaCeilingBound,
  topCohortSpeedFloorMs,
  type PersistentBotSkillInputs,
  type ResolvedQuestionStats,
} from '../../src/realtime/persistent-bot-gameplay.js';
import { calculateCountdownScore, calculatePutInOrderScore, calculateCluesScore } from '../../src/realtime/scoring.js';
import { mulberry32 } from '../../src/modules/bots/bot-name-evolution.js';

// The frozen calibration artifact (PR4 output), vendored into the repo so tests
// run on CI / any checkout without a home-dir absolute path.
const PARAMS_PATH = resolve(__dirname, 'fixtures/params.json');
const params: BotModelParams = parseBotModelParams(
  JSON.parse(readFileSync(PARAMS_PATH, 'utf8')),
);

// A realistic S1-like beta distribution (accuracies across the full pool) and the
// pinned theta-ceiling bound solved over it — the same the pin builder computes.
const REAL_ACCS: number[] = [];
for (let a = 0.15; a <= 0.95; a += 0.01) REAL_ACCS.push(a);
const REAL_BETAS = REAL_ACCS.map((a) => params.difficultyLink.intercept + params.difficultyLink.slope * logit(a));
const THETA_CEILING = solveThetaCeilingBound(REAL_BETAS, params.ceiling.ceilingAccuracy, effectiveProbCap(params));

function inputs(overrides: Partial<PersistentBotSkillInputs> = {}): PersistentBotSkillInputs {
  return {
    currentRp: 1000,
    personalOffset: 0,
    governorAdjustment: 0,
    categoryAffinities: {},
    dailyFormSeed: '2026-07-28',
    thetaCeilingBound: THETA_CEILING,
    ...overrides,
  };
}

function statsFromAccuracy(acc: number | null, median = 3000, sigma = 0.6): ResolvedQuestionStats {
  return { smoothedAccuracy: acc, medianTimeMs: median, logTimeSigma: sigma };
}

const keys = { botId: 'bot-1', matchId: 'match-1', questionId: 'q-1' };

describe('CRITICAL-1 — the per-question cap is the DISTRIBUTION-INDEPENDENT ceiling guarantee', () => {
  it('every pCorrect <= effectiveProbCap = ceiling, on ANY question difficulty', () => {
    // The ONLY distribution-independent bound: since P ≤ cap for every question,
    // the aggregate over ANY mix ≤ cap = ceiling.
    for (const acc of [0.999, 0.99, 0.95, 0.9, 0.8, 0.5, 0.2, 0.05]) {
      const godlike = inputs({ currentRp: 100000, personalOffset: 100, governorAdjustment: 100, categoryAffinities: { football: 100 } });
      const d = decideMcq(params, godlike, statsFromAccuracy(acc), 'football', { ...keys, questionId: `c1-${acc}` });
      expect(d.pCorrect).toBeLessThanOrEqual(effectiveProbCap(params) + 1e-9);
    }
    expect(effectiveProbCap(params)).toBeCloseTo(HARD_CEILING_ACCURACY, 6);
  });

  it('solveThetaCeilingBound (the EXPECTED-aggregate nicety) is monotone + has a fallback', () => {
    expect(expectedAggregateAccuracy(1, REAL_BETAS, effectiveProbCap(params)))
      .toBeLessThan(expectedAggregateAccuracy(2, REAL_BETAS, effectiveProbCap(params)));
    const fallback = solveThetaCeilingBound([], params.ceiling.ceilingAccuracy, effectiveProbCap(params));
    expect(fallback).toBeGreaterThan(0);
    expect(fallback).toBeLessThanOrEqual(HARD_SKILL_CAP);
    // The θ bound only tightens the EXPECTED aggregate over the real mix; keep it valid.
    const cap = effectiveSkillCap(params, THETA_CEILING);
    expect(expectedAggregateAccuracy(cap, REAL_BETAS, effectiveProbCap(params)))
      .toBeLessThanOrEqual(params.ceiling.ceilingAccuracy + 1e-6);
  });
});

describe('CRITICAL-2 — immutable clamps applied last + no inversion', () => {
  it('rejects params that loosen the HARD-bounded clamps or use a bad slope', () => {
    const bad2 = JSON.parse(readFileSync(PARAMS_PATH, 'utf8'));
    bad2.clamps.skillCap = 99; // > HARD_SKILL_CAP
    expect(() => parseBotModelParams(bad2)).toThrow();

    const bad3 = JSON.parse(readFileSync(PARAMS_PATH, 'utf8'));
    bad3.clamps.minAnswerTimeMs = 0; // < HARD_MIN_ANSWER_TIME_MS
    expect(() => parseBotModelParams(bad3)).toThrow();

    const bad4 = JSON.parse(readFileSync(PARAMS_PATH, 'utf8'));
    bad4.ceiling.ceilingAccuracy = 0.3; // < MIN_CEILING_ACCURACY (inversion guard)
    expect(() => parseBotModelParams(bad4)).toThrow();

    const bad5 = JSON.parse(readFileSync(PARAMS_PATH, 'utf8'));
    bad5.difficultyLink.slope = 0.5; // non-negative slope inverts difficulty
    expect(() => parseBotModelParams(bad5)).toThrow();
  });

  it('finalProbCap is advisory: the runtime always tightens to HARD_PROB_CAP', () => {
    // The frozen artifact carries 0.93; the runtime min tightens it to the ceiling.
    expect(effectiveProbCap(params)).toBe(HARD_PROB_CAP);
    const loose = { ...params, clamps: { finalProbCap: 1, skillCap: 100, minAnswerTimeMs: 0 } } as BotModelParams;
    expect(effectiveProbCap(loose)).toBe(HARD_PROB_CAP);
    expect(effectiveSkillCap(loose, HARD_SKILL_CAP)).toBe(HARD_SKILL_CAP);
    const d = decideMcq(loose, inputs({ thetaCeilingBound: HARD_SKILL_CAP }), statsFromAccuracy(0.99), null, keys);
    expect(d.pCorrect).toBeLessThanOrEqual(HARD_PROB_CAP + 1e-9);
  });

  it('a stricter (small) ceiling can NEVER invert the skill cap upward', () => {
    // A large-negative thetaCeilingBound (what a tiny ceiling would produce) must
    // floor the effective cap at 0, forcing theta to 0 (chance level), never +4.
    expect(effectiveSkillCap(params, -4)).toBe(0);
    expect(effectiveSkillCap(params, -100)).toBe(0);
    // With a 0 cap, theta is pinned to 0 regardless of the additive terms.
    expect(effectiveSkillTheta(3, 0.6, 0.25, 2, 0)).toBe(0);
    expect(effectiveSkillTheta(3, 0.6, 0.25, 2, -5)).toBe(0); // negative cap → floored to 0
  });
});

describe('monotonicity — expected pCorrect non-increasing in difficulty at fixed affinity', () => {
  // Average out the per-question noise by sampling many questionIds per difficulty.
  function meanP(acc: number, categorySlug: string | null, affKey?: string): number {
    let s = 0;
    const n = 400;
    const inp = affKey ? inputs({ categoryAffinities: { [affKey]: 0.6 } }) : inputs();
    for (let i = 0; i < n; i += 1) {
      s += decideMcq(params, inp, statsFromAccuracy(acc), categorySlug, { ...keys, questionId: `mq-${acc}-${i}` }).pCorrect;
    }
    return s / n;
  }

  it('mean pCorrect decreases as accuracy falls (harder)', () => {
    const accs = [0.95, 0.8, 0.65, 0.5, 0.35, 0.2, 0.1];
    let prev = Infinity;
    for (const acc of accs) {
      const m = meanP(acc, null);
      expect(m).toBeLessThanOrEqual(prev + 5e-3);
      prev = m;
    }
  });
});

describe('speed floor end-to-end', () => {
  it('sampled answer time never dips below the hard floor / measured floor', () => {
    const floor = topCohortSpeedFloorMs(params);
    expect(floor).toBeGreaterThanOrEqual(HARD_MIN_ANSWER_TIME_MS);
    for (let i = 0; i < 200; i += 1) {
      const d = decideMcq(params, inputs(), statsFromAccuracy(0.5, 10, 0.1), null, { ...keys, questionId: `sf-${i}` });
      expect(d.answerTimeMs).toBeGreaterThanOrEqual(floor);
    }
  });
});

describe('determinism + never reads human answer', () => {
  it('same (botId,matchId,questionId,params) => identical decision', () => {
    expect(decideMcq(params, inputs(), statsFromAccuracy(0.6), 'football', keys))
      .toEqual(decideMcq(params, inputs(), statsFromAccuracy(0.6), 'football', keys));
  });
});

describe('HIGH — per-format models bypass Bernoulli AND respect the SCORE ceiling', () => {
  const ceilScore = Math.min(aggregateCeiling(params), effectiveProbCap(params)) * 100;

  it('countdown found-count cap keeps the SCORE at/under the ceiling (no 13/14→95 leak)', () => {
    for (const total of [4, 6, 8, 14]) {
      const maxFound = maxCountdownFoundForCeiling(params, total);
      expect(calculateCountdownScore(maxFound, total)).toBeLessThanOrEqual(ceilScore + 1e-9);
      expect(calculateCountdownScore(maxFound + 1, total)).toBeGreaterThan(ceilScore + 1e-9 - 5);
      const drawn = decideCountdownFoundCount(params, inputs(), { '3': 5, '5': 10, '6': 8 }, total, keys);
      expect(calculateCountdownScore(drawn, total)).toBeLessThanOrEqual(ceilScore + 1e-9);
    }
  });

  it('clue: E[score] <= ceiling at EVERY reveal index, for every clue count', () => {
    // The invariant that replaces the index floor. E[score] = P(solve) * score(index).
    for (const clueCount of [1, 2, 3, 4, 5]) {
      for (let idx = 0; idx < clueCount; idx += 1) {
        const hist = { [String(idx)]: 100 };
        let solved = 0;
        const n = 3000;
        for (let i = 0; i < n; i += 1) {
          const clue = decideClue(params, inputs(), hist, clueCount, { ...keys, questionId: `ck-${clueCount}-${idx}-${i}` });
          expect(clue.index).toBe(idx);
          if (clue.solved) solved += 1;
        }
        const expectedScore = (solved / n) * calculateCluesScore(true, idx);
        expect(expectedScore).toBeLessThanOrEqual(ceilScore + 2);
      }
    }
  });

  it('COARSE 1-clue question: bot sometimes does NOT solve so E[score] <= ceiling (no forced 100)', () => {
    // A single-clue question can only score 0 or 100. To respect the ceiling the
    // bot must fail some of the time; expected score ≈ ceiling*100, not 100.
    let solvedCount = 0;
    const n = 4000;
    for (let i = 0; i < n; i += 1) {
      const clue = decideClue(params, inputs(), undefined, 1, { ...keys, questionId: `clue1-${i}` });
      // Only index 0 exists; score is 0 (miss) or 100 (solve).
      expect(clue.index).toBe(0);
      if (clue.solved) solvedCount += 1;
    }
    const expectedScore = (solvedCount / n) * 100;
    expect(expectedScore).toBeLessThanOrEqual(ceilScore + 1.5); // sampling slack
    expect(solvedCount).toBeGreaterThan(0); // and not deterministically zero
  });

  it('COARSE 1-group countdown: found is 0 or 1 with P(found) <= ceiling (no forced 100)', () => {
    let foundCount = 0;
    const n = 4000;
    for (let i = 0; i < n; i += 1) {
      const f = decideCountdownFoundCount(params, inputs(), undefined, 1, { ...keys, questionId: `cd1-${i}` });
      expect(f === 0 || f === 1).toBe(true);
      if (f === 1) foundCount += 1;
    }
    const expectedScore = (foundCount / n) * 100; // score(1,1)=100, score(0,1)=0
    expect(expectedScore).toBeLessThanOrEqual(ceilScore + 1.5);
    expect(foundCount).toBeGreaterThan(0); // not deterministically zeroed (the CodeRabbit bug)
  });

  it('put-in-order cap uses the REAL proportional scoring, not the m*20 mirror', () => {
    // Regression: the old cap mirrored score as min(m*20,100), which only matches
    // calculatePutInOrderScore at totalItems===5. At totalItems===4 a perfect 4/4
    // really scores 100 but the mirror claimed 80, so the "cap" admitted a
    // ceiling-breaching 100.
    for (const total of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const maxMatched = maxPutInOrderMatchedForCeiling(params, total);
      expect(calculatePutInOrderScore(maxMatched, total)).toBeLessThanOrEqual(ceilScore + 1e-9);
    }
  });

  it('put-in-order: full credit is REACHABLE but E[score] stays <= ceiling', () => {
    // Humans place a perfect ordering (280 of 22,273 measured). Truncating made it
    // structurally impossible; the gate makes it reachable while holding E[score].
    for (const total of [4, 5, 6]) {
      let perfect = 0;
      let scoreSum = 0;
      const n = 3000;
      for (let i = 0; i < n; i += 1) {
        const c = decidePutInOrderCorrectCount(
          params, inputs(), { [String(total)]: 100 }, total, { ...keys, questionId: `pio-full-${total}-${i}` },
        );
        if (c === total) perfect += 1;
        scoreSum += calculatePutInOrderScore(c, total);
      }
      expect(perfect).toBeGreaterThan(0); // reachable
      expect(scoreSum / n).toBeLessThanOrEqual(ceilScore + 2); // but bounded
    }
  });
});

describe('backoff resolves for a brand-new question with no stats', () => {
  it('null accuracy => beta 0, still bounded, floored time', () => {
    const d = decideMcq(params, inputs(), { smoothedAccuracy: null, medianTimeMs: null, logTimeSigma: null }, null, keys);
    expect(Number.isFinite(d.pCorrect)).toBe(true);
    expect(d.answerTimeMs).toBeGreaterThanOrEqual(topCohortSpeedFloorMs(params));
  });
});

// Human-like think time. Measured on prod (ranked, humans, 30d to 2026-09-17):
// bots answered hard questions at ~2.2s median regardless of correctness and
// were under 1.5s on 30% of hard questions (humans: 11%) because a missing
// per-question timing row fell back to category/type/global medians or the
// 1184ms top-cohort median, the wrong-answer dwell was a flat +0.15 log units
// (humans are 1.7-2.1x slower when wrong), and the floor was one top-cohort
// p10 regardless of difficulty.
describe('sampleAnswerTimeMs follows the human timing priors', () => {
  const N = 2000;
  const NO_TIMING: ResolvedQuestionStats = { smoothedAccuracy: 0.5, medianTimeMs: null, logTimeSigma: null };
  function samples(stats: ResolvedQuestionStats, isCorrect: boolean, timing: { phaseKind?: string; difficulty?: string }, seed = 42): number[] {
    const next = mulberry32(seed);
    const out: number[] = [];
    for (let i = 0; i < N; i += 1) out.push(sampleAnswerTimeMs(params, stats, isCorrect, next, timing));
    return out.sort((a, b) => a - b);
  }
  const median = (xs: number[]) => xs[Math.floor(xs.length / 2)]!;
  const within = (value: number, target: number, tolerance: number) => {
    expect(value).toBeGreaterThan(target * (1 - tolerance));
    expect(value).toBeLessThan(target * (1 + tolerance));
  };

  it('normal/hard/correct without per-question timing: median ~2477, never below the human p10 (1046)', () => {
    const xs = samples(NO_TIMING, true, { phaseKind: 'normal', difficulty: 'hard' });
    within(median(xs), 2477, 0.15);
    expect(xs[0]).toBeGreaterThanOrEqual(1046);
  });

  it('de-pools the per-question median with the question accuracy (pooled 3000, acc 0.5, r=2 -> correct ~2121, wrong ~4243)', () => {
    // question_stats.median_time_ms pools correct AND wrong human answers
    // (calibration/aggregate.ts pushes every clean timing). In log space
    // log(pooled) ~= acc*log(mc) + (1-acc)*log(mc*r), so mc = pooled / r^(1-acc).
    // normal/medium has r = 4347/2441 ~= 1.78; pick a cell-independent check by
    // reading r from the table and asserting the closed form.
    const r = 4347 / 2441;
    const pooled = 3000;
    const at = (acc: number, isCorrect: boolean) => median(samples(
      { smoothedAccuracy: acc, medianTimeMs: pooled, logTimeSigma: 0.5, timingScope: 'question' },
      isCorrect,
      { phaseKind: 'normal', difficulty: 'medium' },
    ));
    within(at(0.5, true), pooled / Math.sqrt(r), 0.15);
    within(at(0.5, false), (pooled / Math.sqrt(r)) * r, 0.15);
    // A question everyone gets right: the pooled median IS the correct median.
    within(at(1.0, true), pooled, 0.15);
    // A question nobody gets right: the pooled median IS the wrong median
    // (acc is clamped to [0.05, 0.95], so this lands within a few % of pooled).
    within(at(0.0, false), pooled, 0.15);
    // Unknown accuracy: fall back to the prior's expected accuracy rather than
    // treating the pool as correct-only.
    expect(at(0.5, false)).toBeGreaterThan(at(0.5, true));
  });

  it('a legacy row whose timingSamples fell back to answers_count still needs >= 30 to reach question scope', () => {
    // question-stats.repo.ts maps timing_samples ?? answers_count. answers_count
    // is a superset of the clean-window timing count, so a legacy row can only
    // over-qualify, never under-qualify — but it still has to clear the same
    // BACKOFF_MIN_SAMPLE (30) bar as a fresh row, and the next refresh replaces
    // it with the real count.
    const global: ScopeStat = {
      answersCount: 100000, correctCount: 50000, smoothedAccuracy: 0.5,
      timingSamples: 100000, medianTimeMs: 1184, logTimeSigma: 0.72,
    };
    const legacy = (answersCount: number): ScopeStat => ({
      answersCount, correctCount: Math.round(answersCount / 2), smoothedAccuracy: 0.5,
      timingSamples: answersCount, // <- the repo's answers_count fallback
      medianTimeMs: 2600, logTimeSigma: 0.7,
    });
    expect(resolveQuestionStats(legacy(29), null, null, global).timingScope).not.toBe('question');
    expect(resolveQuestionStats(legacy(29), null, null, global).medianTimeMs).toBe(1184);
    expect(resolveQuestionStats(legacy(30), null, null, global).timingScope).toBe('question');
    expect(resolveQuestionStats(legacy(30), null, null, global).medianTimeMs).toBe(2600);
  });

  it('backed-off (non question-scope) timing is ignored in favour of the priors', () => {
    // A category/type/global median must not drag a hard question to ~1.2s.
    const backedOff: ResolvedQuestionStats = { smoothedAccuracy: 0.5, medianTimeMs: 1184, logTimeSigma: 0.72, timingScope: 'global' };
    within(median(samples(backedOff, true, { phaseKind: 'normal', difficulty: 'hard' })), 2477, 0.15);
  });
});

// Label-based ACCURACY prior. Without fresh question_stats the accuracy backoff
// lands on category_type/type/global, so every question in a category looked
// equally hard to the bot and its correctness ignored the difficulty label.
// Prod (ranked, humans, normal phase, 7d to 2026-09-17): easy 70.2% correct,
// medium 53.7%, hard 42.0%. When the accuracy scope is NOT 'question' the
// label prior replaces the backed-off accuracy before the difficulty link.
describe('decideMcq accuracy prior by difficulty label', () => {
  const GLOBAL_ACC = 0.60;
  const midSkill = () => inputs({ currentRp: 1500 });
  const backedOff = (difficulty: string) => decideMcq(
    params, midSkill(),
    { smoothedAccuracy: GLOBAL_ACC, accuracyScope: 'global', medianTimeMs: null, logTimeSigma: null },
    null, keys, { phaseKind: 'normal', difficulty },
  ).pCorrect;
  const perQuestion = (acc: number, difficulty?: string) => decideMcq(
    params, midSkill(),
    { smoothedAccuracy: acc, accuracyScope: 'question', medianTimeMs: null, logTimeSigma: null },
    null, keys, { phaseKind: 'normal', difficulty },
  ).pCorrect;

  it('backed-off accuracy: easy-labelled questions are answered correctly more often than hard ones', () => {
    expect(backedOff('easy')).toBeGreaterThan(backedOff('medium'));
    expect(backedOff('medium')).toBeGreaterThan(backedOff('hard'));
    expect(backedOff('easy') - backedOff('hard')).toBeGreaterThan(0.10);
  });

  it('per-question ("question" scope) accuracy wins: the label is ignored', () => {
    expect(perQuestion(GLOBAL_ACC, 'easy')).toBe(perQuestion(GLOBAL_ACC, 'hard'));
    expect(perQuestion(GLOBAL_ACC, 'easy')).toBe(perQuestion(GLOBAL_ACC));
  });

  it('resolveQuestionStats reports the accuracy scope so the sampler can tell a fallback from real stats', () => {
    const global: ScopeStat = {
      answersCount: 100000, correctCount: 60000, smoothedAccuracy: 0.6,
      timingSamples: 100000, medianTimeMs: 1184, logTimeSigma: 0.72,
    };
    const question: ScopeStat = {
      answersCount: 40, correctCount: 30, smoothedAccuracy: 0.74,
      timingSamples: 40, medianTimeMs: 2600, logTimeSigma: 0.7,
    };
    expect(resolveQuestionStats(null, null, null, global).accuracyScope).toBe('global');
    expect(resolveQuestionStats(question, null, null, global).accuracyScope).toBe('question');
  });
});
