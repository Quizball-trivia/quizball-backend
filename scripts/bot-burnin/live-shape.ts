/**
 * A ranked fixture shaped like live ranked matches, for a result the scheduler has already decided.
 *
 * simulator.ts draws every answer independently and turns correct answers straight into goals, so its matches are
 * almost never one-sided: 0.04% of seats answer 12/12 and 2.3% win to nil, against 8.7% and 21% for real players.
 * Here a player has good and bad days (per-match form), how level the regular questions were decides how often the
 * match goes to a shootout, the winner's answer lead decides by how much it is won, shootouts are played kick by kick as possession-resolution.ts plays them, and
 * some matches end with the loser quitting. Points per correct answer follow live answer speeds.
 *
 * Tables: prod ranked matches of 12 questions, 2026-11-29 to 2026-12-06: 9,751 decided on goals, by a shootout or by
 * a forfeit (level shootouts and point fallbacks left out: the burn-in writes neither). Each row is a count of
 * matches; nothing here identifies a player.
 */
import type { BotModelParams } from '../../src/modules/bots/calibration/params-schema.js';
import type { Rng } from './rng.js';
import type { SimulatedFixture } from './simulator.js';

const TOTAL_QUESTIONS = 12;
/**
 * Fit on the 1,700-bot roster (20,000 random pairings, live winners), shares of all matches unless noted: shootouts
 * 12.4% (live 13.6%), forfeits 10.9% (10.8%), seats winning to nil 27.8% (26.4%); in matches won on goals the winner
 * answered no more than the loser in about 15% (14.3%), and 1-0 / 2-0 / 2-1 / 3-0 make about 24 / 22 / 17 / 16%
 * (24.7 / 22.5 / 18.3 / 14.1%); shootout winners end level or behind / 1-2 / 3-4 / 5+ answers ahead in about
 * 22 / 32 / 30 / 15% (27 / 35 / 27 / 11%); a forfeit's winner leads by 2.24 answers (2.38) and 18% of forfeits are
 * level on goals (16%). Perfect matches reach about 5.4% of seats against 9.2% live: the calibrated bots answer a
 * little worse per question than the players they were fitted on, and that calibration also drives their live play,
 * so it is left alone here.
 */
/** Standard deviation of a player's per-match form on the logit scale. */
export const FORM_SD = 0.5;
/** How strongly the answer lead predicts the winner, in logit per answer. */
export const LEAD_SLOPE = 1.3;
/** Share of matches that end with the loser quitting: 1,053 of 9,751. */
export const FORFEIT_SHARE = 1053 / 9751;
/**
 * Rounds played when the loser quit, 2 to 12 (live, a quit before round 2 is a no-contest: match-forfeit.service
 * RANKED_EARLY_FORFEIT_MIN_ROUNDS; the 4% of quits during a last attack or shootout are left out).
 */
const FORFEIT_ROUNDS = [43, 61, 110, 184, 114, 64, 52, 63, 88, 175, 41] as const;
const MIN_FORFEIT_ROUNDS = 2;
/** How strongly the answer lead predicts who stayed when the other quit. */
export const FORFEIT_LEAD_SLOPE = 1.3;
/**
 * Quitters are mostly having a bad day: live, they answer 2.5 of 7.4 questions right against the winner's 4.9. Their
 * form that match is lowered by this much (logit).
 */
export const QUITTER_FORM_DROP = 0.8;
/**
 * Most goals a seat scores with 0..12 correct answers (99th percentile, live). A goal needs a 100-point possession
 * lead built from correct answers; nobody scores more goals than correct answers.
 */
const GOAL_CAP = [0, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7] as const;
const goalCap = (correct: number) => GOAL_CAP[Math.min(correct, TOTAL_QUESTIONS)]!;
/** Points for a correct answer, 10 to 100 by speed: live counts of correct answers in won-on-goals ranked matches. */
const ANSWER_POINTS = [53, 123, 105, 417, 297, 1061, 964, 2349, 2646, 4802] as const;
/** Shootout kicks each, before a still-level shootout is a draw (POSSESSION_MAX_SUDDEN_DEATH_ROUNDS = 0). */
const REGULATION_KICKS = 5;
/**
 * When shooter and keeper both answer correctly the faster one wins the duel, and equal (10-point stepped) points are
 * a save; with no per-answer times here, a both-correct kick is a goal this often.
 */
const BOTH_CORRECT_GOAL = 0.4;

type Bucket = 0 | 1 | 2 | 3;
/** Winner's correct answers minus the loser's: ≤0, 1–2, 3–4, 5+. */
function bucket(lead: number): Bucket {
  return lead <= 0 ? 0 : lead <= 2 ? 1 : lead <= 4 ? 2 : 3;
}

/**
 * Matches decided by a shootout vs on goals, by the gap in correct answers over the 12 regular questions, either way
 * (0, 1, …, 7+): whether a match goes to a shootout depends on how level it was, not on who wins it. Prod,
 * 2026-12-03 to 12-06; drawn shootouts left out, as the burn-in writes none.
 */
const SHOOTOUT_BY_GAP: readonly [number, number][] = [
  [161, 295], [254, 720], [100, 673], [29, 595], [5, 410], [1, 217], [0, 100], [0, 73],
];
/** Winning goal margin 1, 2, 3, … per lead bucket (matches decided on goals). */
const MARGIN: readonly (readonly number[])[] = [
  [931, 112, 11, 1],
  [1810, 973, 156, 12],
  [555, 948, 661, 122, 11, 1],
  [22, 157, 362, 337, 133, 38, 13, 1, 1],
];
/** Loser's goals 0, 1, 2 by winning margin 1, 2, 3+. */
const LOSER_GOALS: readonly (readonly number[])[] = [[1818, 1350, 149], [1658, 506, 25], [1668, 189, 3]];
/** Goals each side had when the match went to a shootout: 0-0, 1-1, 2-2, 3-3. */
const LEVEL_GOALS = [317, 779, 219, 14] as const;
/** Goals winner-loser when the loser quit; the winner can be level or behind on goals at that moment. */
const FORFEIT_SCORES: readonly [number, number, number][] = [
  [1, 0, 297], [2, 0, 287], [3, 0, 162], [0, 0, 113], [1, 1, 51], [4, 0, 48], [3, 1, 24], [2, 1, 24], [0, 1, 12],
  [5, 0, 11], [2, 2, 5], [4, 1, 5], [0, 2, 4], [5, 1, 3], [6, 0, 2], [0, 3, 2], [8, 0, 1], [3, 3, 1], [2, 3, 1],
];

function weighted(rng: Rng, weights: readonly number[]): number {
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rng.next() * total;
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i]!;
    if (r < 0) return i;
  }
  return weights.length - 1;
}

function normal(rng: Rng): number {
  const u = Math.max(rng.next(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng.next());
}

function binomial(rng: Rng, n: number, p: number): number {
  let k = 0;
  for (let i = 0; i < n; i++) if (rng.bernoulli(p)) k++;
  return k;
}

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** Per-question accuracy on the day: the calibrated model at average difficulty, shifted by form. */
function accuracy(theta: number, form: number, params: BotModelParams): number {
  return Math.min(sigmoid(theta + form - params.difficultyLink.intercept), params.clamps.finalProbCap);
}

type Shootout = { penW: number; penL: number; correctW: number; correctL: number; kicks: number; wWins: boolean };

/**
 * Kick by kick, shooters alternating; both players answer every kick's question. Ends when one side can no longer be
 * caught (penaltyWinnerSeat) or after five kicks each. Null when level after five each: a draw.
 */
function shootout(rng: Rng, accW: number, accL: number): Shootout | null {
  const s: Shootout = { penW: 0, penL: 0, correctW: 0, correctL: 0, kicks: 0, wWins: true };
  const kicks = { w: 0, l: 0 };
  let shooterIsW = rng.bernoulli(0.5);
  for (;;) {
    const w = rng.bernoulli(accW);
    const l = rng.bernoulli(accL);
    s.correctW += w ? 1 : 0;
    s.correctL += l ? 1 : 0;
    const [shot, keeper] = shooterIsW ? [w, l] : [l, w];
    const goal = shot && (!keeper || rng.bernoulli(BOTH_CORRECT_GOAL));
    if (shooterIsW) { kicks.w += 1; s.penW += goal ? 1 : 0; } else { kicks.l += 1; s.penL += goal ? 1 : 0; }
    s.kicks += 1;
    if (s.penW > s.penL + REGULATION_KICKS - kicks.l) return s;
    if (s.penL > s.penW + REGULATION_KICKS - kicks.w) return { ...s, wWins: false };
    if (kicks.w >= REGULATION_KICKS && kicks.l >= REGULATION_KICKS) return null;
    shooterIsW = !shooterIsW;
  }
}

const MAX_DRAWS = 256;


export function simulateLiveShapedFixture(
  thetaA: number, thetaB: number, params: BotModelParams, rng: Rng, winnerIsA: boolean,
  shape: { formSd?: number; leadSlope?: number; forfeitShare?: number; forfeitLeadSlope?: number; quitterFormDrop?: number } = {},
): SimulatedFixture {
  const formSd = shape.formSd ?? FORM_SD;
  const leadSlope = shape.leadSlope ?? LEAD_SLOPE;
  const forfeitLeadSlope = shape.forfeitLeadSlope ?? FORFEIT_LEAD_SLOPE;
  const quitterDrop = shape.quitterFormDrop ?? QUITTER_FORM_DROP;
  const [thetaW, thetaL] = winnerIsA ? [thetaA, thetaB] : [thetaB, thetaA];
  const forfeit = rng.bernoulli(shape.forfeitShare ?? FORFEIT_SHARE);
  const rounds = forfeit ? MIN_FORFEIT_ROUNDS + weighted(rng, FORFEIT_ROUNDS) : TOTAL_QUESTIONS;
  const points = (correct: number) => {
    let total = 0;
    for (let i = 0; i < correct; i++) total += 10 * (1 + weighted(rng, ANSWER_POINTS));
    return total;
  };
  /**
   * The scorecard, or null when the regular rounds' points could not have scored those goals. Possession moves by the
   * points difference each round (the 2x speed streak at most doubles a side's points), a goal takes it to 100 and
   * resets it, so a goal uses up 100 to 299 of it; the rest is lost at half-time and at the end, under 100 each time.
   */
  const card = (
    decision: SimulatedFixture['decision'], goalsW: number, goalsL: number, cW: number, cL: number,
    questionsPlayed?: number, so?: Shootout,
  ): SimulatedFixture | null => {
    const [pW, pL] = [points(cW), points(cL)];
    const halves = rounds > TOTAL_QUESTIONS / 2 ? 2 : 1;
    const possible = (p: number, q: number, g: number, gOther: number) =>
      p >= 100 * g
      && p - 2 * q < 299 * g - 100 * gOther + 100 * halves
      && 2 * p - q > 100 * g - 299 * gOther - 100 * halves;
    if (!possible(pW, pL, goalsW, goalsL) || !possible(pL, pW, goalsL, goalsW)) return null;
    const w = {
      goals: goalsW, penaltyGoals: so?.penW ?? 0, totalPoints: pW + points(so?.correctW ?? 0),
      correctAnswers: cW + (so?.correctW ?? 0),
    };
    const l = {
      goals: goalsL, penaltyGoals: so?.penL ?? 0, totalPoints: pL + points(so?.correctL ?? 0),
      correctAnswers: cL + (so?.correctL ?? 0),
    };
    return {
      winnerIsA, decision, scoreA: winnerIsA ? w : l, scoreB: winnerIsA ? l : w,
      ...(questionsPlayed === undefined ? {} : { questionsPlayed }),
    };
  };
  // A goal resets the possession swing, so a round scores at most one goal between both sides, and a goal comes in a
  // round the other side got wrong (live: 99.3% of ranked matches have at least as many such rounds as goals).
  const feasible = (goalsW: number, goalsL: number, cW: number, cL: number) =>
    goalsW <= goalCap(cW) && goalsL <= goalCap(cL) && goalsW + goalsL <= rounds
    && goalsW <= rounds - cL && goalsL <= rounds - cW;
  const shootoutShare = (gap: number) => {
    const [shootouts, onGoals] = SHOOTOUT_BY_GAP[Math.min(Math.abs(gap), SHOOTOUT_BY_GAP.length - 1)]!;
    return shootouts / (shootouts + onGoals);
  };

  let cW = 0;
  for (let i = 0; i < MAX_DRAWS; i++) {
    // Both days drawn, then accepted in proportion to how likely they make this side's win, so an upset comes with
    // the underdog's good day rather than an unexplained scoreline. A scoreline the answers could not have produced
    // is redrawn with new answers.
    const accW = accuracy(thetaW, normal(rng) * formSd, params);
    const accL = accuracy(thetaL, normal(rng) * formSd - (forfeit ? quitterDrop : 0), params);
    cW = binomial(rng, rounds, accW);
    const cL = binomial(rng, rounds, accL);

    if (forfeit) {
      if (!rng.bernoulli(sigmoid(forfeitLeadSlope * (cW - cL)))) continue;
      const [goalsW, goalsL] = FORFEIT_SCORES[weighted(rng, FORFEIT_SCORES.map((s) => s[2]))]!;
      if (!feasible(goalsW, goalsL, cW, cL)) continue;
      const f = card('forfeit', goalsW, goalsL, cW, cL, rounds);
      if (f) return f;
      continue;
    }

    // How level the game was decides whether it goes to a shootout; this side's chance to win then accepts the
    // answers: on goals by its answer lead, in a shootout by the kicks (a drawn shootout is replayed, since the
    // burn-in writes only decided ones).
    const lead = cW - cL;
    let so = shootout(rng, accW, accL);
    for (let k = 0; k < MAX_DRAWS && !so; k++) so = shootout(rng, accW, accL);
    const weightG = (1 - shootoutShare(lead)) * sigmoid(leadSlope * lead);
    const weightS = so?.wWins ? shootoutShare(lead) : 0;
    if (!rng.bernoulli(weightG + weightS)) continue;

    if (so?.wWins && rng.bernoulli(weightS / (weightG + weightS))) {
      const level = weighted(rng, LEVEL_GOALS);
      if (!feasible(level, level, cW, cL)) continue;
      const f = card('penalty_goals', level, level, cW, cL, TOTAL_QUESTIONS + so.kicks, so);
      if (f) return f;
      continue;
    }

    const b = bucket(lead);
    const margin = 1 + weighted(rng, MARGIN[b]!);
    const goalsL = weighted(rng, LOSER_GOALS[Math.min(margin, 3) - 1]!);
    if (!feasible(goalsL + margin, goalsL, cW, cL)) continue;
    const f = card('goals', goalsL + margin, goalsL, cW, cL);
    if (f) return f;
  }
  // Practically unreachable (a winner who keeps answering nothing): 1-0 against a loser who answered nothing, the goal
  // from one 100-point answer and every other answer worth 10, which the possession rules allow at any length.
  const answered = Math.min(Math.max(cW, 1), rounds);
  const w = { goals: 1, penaltyGoals: 0, totalPoints: 100 + 10 * (answered - 1), correctAnswers: answered };
  const l = { goals: 0, penaltyGoals: 0, totalPoints: 0, correctAnswers: 0 };
  return {
    winnerIsA, decision: forfeit ? 'forfeit' : 'goals', scoreA: winnerIsA ? w : l, scoreB: winnerIsA ? l : w,
    ...(forfeit ? { questionsPlayed: rounds } : {}),
  };
}
