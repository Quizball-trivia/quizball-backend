import { describe, it, expect } from 'vitest';
import { fitLatentSkill, type LatentAnswer } from '../../src/modules/bots/calibration/latent-skill.js';
import { pearson, rmse, sigmoid } from '../../src/modules/bots/calibration/math.js';

/** Deterministic mulberry32 (same algorithm as src/core/rng.ts). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next(): number {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Synthetic {
  answers: LatentAnswer[];
  trueTheta: Map<string, number>;
  players: string[];
}

/**
 * Correct generative model (finding #3): each question has exactly ONE fixed
 * difficulty (no per-observation format randomization). P(correct) =
 * sigmoid(theta_p - beta_q). `answersPerPlayer` controls the per-player sample
 * so we can exercise the sparse-at-scale regime.
 */
function makeSynthetic(nPlayers: number, nQuestions: number, answersPerPlayer: number, seed: number): Synthetic {
  const rng = mulberry32(seed);
  const gauss = (): number => {
    let u = 0;
    let v = 0;
    while (u === 0) u = rng();
    while (v === 0) v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };

  const players: string[] = [];
  const trueTheta = new Map<string, number>();
  for (let i = 0; i < nPlayers; i += 1) {
    const id = `p${i}`;
    players.push(id);
    trueTheta.set(id, gauss());
  }
  const trueBeta = new Map<string, number>();
  for (let j = 0; j < nQuestions; j += 1) trueBeta.set(`q${j}`, gauss() * 1.2);

  const answers: LatentAnswer[] = [];
  for (const p of players) {
    for (let k = 0; k < answersPerPlayer; k += 1) {
      const qId = `q${Math.floor(rng() * nQuestions)}`;
      const z = trueTheta.get(p)! - trueBeta.get(qId)!;
      answers.push({ playerId: p, questionId: qId, correct: rng() < sigmoid(z) ? 1 : 0 });
    }
  }
  return { answers, trueTheta, players };
}

describe('fitLatentSkill synthetic recovery (Rasch, no format term)', () => {
  it('recovers known player skills from simulated Bernoulli answers', () => {
    const { answers, trueTheta, players } = makeSynthetic(120, 60, 120, 12345);
    const fit = fitLatentSkill(answers);

    // Compare only players present in the fit (a degenerate player, if any, is
    // dropped). Recenter the true skills of that same subset to mean 0.
    const present = players.filter((p) => fit.theta.has(p));
    const recovered = present.map((p) => fit.theta.get(p)!);
    const truthRaw = present.map((p) => trueTheta.get(p)!);
    const truthMean = truthRaw.reduce((s, x) => s + x, 0) / truthRaw.length;
    const truth = truthRaw.map((x) => x - truthMean);

    expect(pearson(truth, recovered)).toBeGreaterThan(0.9);
    expect(rmse(truth, recovered)).toBeLessThan(0.4);
    expect(fit.converged).toBe(true);
  });

  it('anchoring keeps mean(theta) at machine zero (identifiability preserved)', () => {
    const { answers } = makeSynthetic(80, 50, 80, 99);
    const fit = fitLatentSkill(answers);
    const meanTheta = [...fit.theta.values()].reduce((s, x) => s + x, 0) / fit.theta.size;
    expect(Math.abs(meanTheta)).toBeLessThan(1e-9);
  });
});

describe('perfect separation (the prod non-convergence pathology)', () => {
  /**
   * Builds a normal cohort PLUS perfectly-separated params: `nEasy` questions
   * everyone answered 100% correctly and one player who answered 100% correctly.
   * These carry no discriminative info and, under a weak ridge, drift to a large
   * ridge-set magnitude that (with the OLD post-step anchor) pinned updateNorm
   * just above tolerance forever.
   */
  function withSeparation(nEasy: number, seed: number): { answers: LatentAnswer[]; easyIds: string[]; godId: string } {
    const { answers, players } = makeSynthetic(80, 60, 80, seed);
    const rng = mulberry32(seed ^ 0x1234);
    const easyIds: string[] = [];
    for (let e = 0; e < nEasy; e += 1) {
      const qId = `qEasy${e}`;
      easyIds.push(qId);
      for (let k = 0; k < 4; k += 1) answers.push({ playerId: players[Math.floor(rng() * players.length)], questionId: qId, correct: 1 });
    }
    const godId = 'pGod';
    for (let k = 0; k < 50; k += 1) answers.push({ playerId: godId, questionId: `q${Math.floor(rng() * 60)}`, correct: 1 });
    return { answers, easyIds, godId };
  }

  it('CONVERGES on perfectly-separated data and excludes the degenerate params', () => {
    const { answers, easyIds, godId } = withSeparation(40, 2024);
    const fit = fitLatentSkill(answers, { maxIters: 40000 });
    // The whole point: this used to plateau at ~1.05e-4 forever; now it converges.
    expect(fit.converged).toBe(true);
    expect(fit.iters).toBeLessThan(5000);
    expect(fit.finalUpdateNorm).toBeLessThan(1e-4);
    // Degenerate params were dropped and are NOT in the fitted maps.
    expect(fit.excluded.questions.length).toBe(easyIds.length);
    expect(fit.excluded.players).toContain(godId);
    for (const q of easyIds) expect(fit.beta.has(q)).toBe(false);
    expect(fit.theta.has(godId)).toBe(false);
  });
});
