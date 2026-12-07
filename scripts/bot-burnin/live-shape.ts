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
 * 12.9% (live 13.6%), forfeits 10.3% (10.8%), seats winning to nil 27.4% (26.4%); in matches won on goals the winner
 * answered no more than the loser in about 11% (14.3%), and 1-0 / 2-0 / 2-1 / 3-0 make about 23 / 23 / 18 / 16%
 * (24.7 / 22.5 / 18.3 / 14.1%); shootout winners end level or behind / 1-2 / 3-4 / 5+ answers ahead in about
 * 24 / 34 / 30 / 12% (27 / 35 / 27 / 11%); a forfeit's winner leads by 2.08 answers (2.38) and 17% of forfeits are
 * level on goals (16%). Perfect matches reach about 5.5% of seats against 9.2% live: the calibrated bots answer a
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
const QUESTIONS_PER_HALF = TOTAL_QUESTIONS / 2;
/**
 * Question types of a half (possession-payload-mappers NORMAL_HALF_SEQUENCE, the default mixed format): four speed-scored
 * multiple choice, then put-in-order, correct only when fully in order and then worth 100, then a clue chain, worth
 * 100 down to 20 by the clue it was solved on.
 */
const PUT_IN_ORDER_SLOT = 4;
const CLUE_CHAIN_SLOT = 5;
const CLUE_POINTS = [100, 80, 60, 40, 20] as const;
/** Correct clue-chain solves by the clue they came on (persistent-bot-gameplay PROD_CLUE_INDEX_PRIOR, prod). */
const CLUE_SOLVED_ON = [11710, 8424, 4677, 2183, 1136] as const;
/** Round orders tried per scorecard before its answers are redrawn. */
const ROUND_ORDER_TRIES = 48;

/** Possession going into a regular round, with the 2x speed streak (sides 0 and 1). */
export type Possession = { diff: number; holder: 0 | 1 | null; candidate: 0 | 1 | null; count: number };
export const kickOff = (): Possession => ({ diff: 0, holder: null, candidate: null, count: 0 });

/**
 * One regular round, as possession-resolution.ts resolves it (applyDeltaAndGoalCheck, then resolveSpeedStreak):
 * the streak holder's points count double, a swing to ±100 is a goal and resets possession and the streak, and a side
 * that out-scores the other two rounds running takes the streak. Returns the side that scored, or null.
 */
export function resolveRound(s: Possession, base: readonly [number, number]): 0 | 1 | null {
  const next = s.diff + base[0] * (s.holder === 0 ? 2 : 1) - base[1] * (s.holder === 1 ? 2 : 1);
  const goal = next >= 100 ? 0 : next <= -100 ? 1 : null;
  s.diff = goal === null ? Math.max(-99, Math.min(99, next)) : 0;
  const q = goal !== null ? null : base[0] > base[1] && base[0] > 0 ? 0 : base[1] > base[0] && base[1] > 0 ? 1 : null;
  if (q === null) {
    Object.assign(s, { holder: null, candidate: null, count: 0 });
    return goal;
  }
  const count = q === s.candidate ? Math.min(2, s.count + 1) : 1;
  Object.assign(s, { holder: s.holder === q || count >= 2 ? q : null, candidate: q, count });
  return goal;
}

/** Which of `n` rounds a side answered correctly: `k` of them, at random. */
function spread(rng: Rng, n: number, k: number): boolean[] {
  const order = Array.from({ length: n }, (_, i) => i);
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(rng.next() * (n - i));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  const hit = new Array<boolean>(n).fill(false);
  for (let i = 0; i < k; i++) hit[order[i]!] = true;
  return hit;
}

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

/** Points for one correct speed-scored answer, at live answer speeds. */
const answerPoints = (rng: Rng) => 10 * (1 + weighted(rng, ANSWER_POINTS));
/** Points for a correct answer to the regular question in this slot of its half. */
function slotPoints(rng: Rng, slot: number): number {
  if (slot === PUT_IN_ORDER_SLOT) return 100;
  if (slot === CLUE_CHAIN_SLOT) return CLUE_POINTS[weighted(rng, CLUE_SOLVED_ON)]!;
  return answerPoints(rng);
}

type Shootout = {
  penW: number; penL: number; correctW: number; correctL: number; pointsW: number; pointsL: number; kicks: number;
  wWins: boolean;
};

/**
 * Kick by kick as applyPenaltyResolution plays it: seat 1 shoots first, then they alternate, and both players answer
 * every kick's question. A kick scores when the shooter is right and the keeper wrong, or the shooter out-points the
 * keeper; equal points are a save. Ends when one side can no longer be caught (penaltyWinnerSeat) or after five
 * kicks each. Null when level after five each: a draw.
 */
function shootout(rng: Rng, accW: number, accL: number, wShootsFirst: boolean): Shootout | null {
  const s: Shootout = { penW: 0, penL: 0, correctW: 0, correctL: 0, pointsW: 0, pointsL: 0, kicks: 0, wWins: true };
  const kicks = { w: 0, l: 0 };
  let shooterIsW = wShootsFirst;
  for (;;) {
    const w = rng.bernoulli(accW) ? answerPoints(rng) : 0;
    const l = rng.bernoulli(accL) ? answerPoints(rng) : 0;
    s.correctW += w > 0 ? 1 : 0;
    s.correctL += l > 0 ? 1 : 0;
    s.pointsW += w;
    s.pointsL += l;
    const [shot, keeper] = shooterIsW ? [w, l] : [l, w];
    const goal = (shot > 0 && keeper === 0) || shot > keeper;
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
  /**
   * Points of the regular rounds for a round order that ends on exactly these goals, or null when none of the orders
   * tried does. The correct answers land in random rounds, are scored as their slot's question type scores them, and
   * are played as the live engine plays them (resolveRound; possession and the streak reset at half-time). A half that
   * would end in a last attack is not used: live, it adds a question.
   */
  const regularRounds = (cW: number, cL: number, goalsW: number, goalsL: number): [number, number] | null => {
    for (let t = 0; t < ROUND_ORDER_TRIES; t++) {
      const hit = [spread(rng, rounds, cW), spread(rng, rounds, cL)] as const;
      const s = kickOff();
      const scored = [0, 0];
      const total: [number, number] = [0, 0];
      let ok = true;
      for (let r = 0; r < rounds && ok; r++) {
        if (r === QUESTIONS_PER_HALF) Object.assign(s, kickOff());
        const slot = r % QUESTIONS_PER_HALF;
        const base = [hit[0][r] ? slotPoints(rng, slot) : 0, hit[1][r] ? slotPoints(rng, slot) : 0] as const;
        total[0] += base[0];
        total[1] += base[1];
        const goal = resolveRound(s, base);
        if (goal !== null) scored[goal]! += 1;
        const lastAttack = (r + 1) % QUESTIONS_PER_HALF === 0
          && ((s.diff >= 50 && hit[0][r] && !hit[1][r]) || (s.diff <= -50 && hit[1][r] && !hit[0][r]));
        ok = scored[0]! <= goalsW && scored[1]! <= goalsL && !lastAttack;
      }
      if (ok && scored[0] === goalsW && scored[1] === goalsL) return total;
    }
    return null;
  };
  /** The scorecard, or null when no round order tried scores exactly those goals with these answers. */
  const card = (
    decision: SimulatedFixture['decision'], goalsW: number, goalsL: number, cW: number, cL: number,
    questionsPlayed?: number, so?: Shootout,
  ): SimulatedFixture | null => {
    const regular = regularRounds(cW, cL, goalsW, goalsL);
    if (!regular) return null;
    const [pW, pL] = regular;
    const w = {
      goals: goalsW, penaltyGoals: so?.penW ?? 0, totalPoints: pW + (so?.pointsW ?? 0), correctAnswers: cW + (so?.correctW ?? 0),
    };
    const l = {
      goals: goalsL, penaltyGoals: so?.penL ?? 0, totalPoints: pL + (so?.pointsL ?? 0), correctAnswers: cL + (so?.correctL ?? 0),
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

  for (let i = 0; i < MAX_DRAWS; i++) {
    // Both days drawn, then accepted in proportion to how likely they make this side's win, so an upset comes with
    // the underdog's good day rather than an unexplained scoreline. A scoreline the answers could not have produced
    // is redrawn with new answers.
    const accW = accuracy(thetaW, normal(rng) * formSd, params);
    const accL = accuracy(thetaL, normal(rng) * formSd - (forfeit ? quitterDrop : 0), params);
    const cW = binomial(rng, rounds, accW);
    const cL = binomial(rng, rounds, accL);

    if (forfeit) {
      if (!rng.bernoulli(sigmoid(forfeitLeadSlope * (cW - cL)))) continue;
      const [goalsW, goalsL] = FORFEIT_SCORES[weighted(rng, FORFEIT_SCORES.map((s) => s[2]))]!;
      // After the twelfth question an unequal score is full time, not a quit: only a level match is still running.
      if (rounds === TOTAL_QUESTIONS && goalsW !== goalsL) continue;
      if (!feasible(goalsW, goalsL, cW, cL)) continue;
      const f = card('forfeit', goalsW, goalsL, cW, cL, rounds);
      if (f) return f;
      continue;
    }

    // How level the game was decides whether it goes to a shootout; this side's chance to win then accepts the
    // answers: on goals by its answer lead, in a shootout by the kicks (a drawn shootout is replayed, since the
    // burn-in writes only decided ones).
    const lead = cW - cL;
    let so = shootout(rng, accW, accL, winnerIsA);
    for (let k = 0; k < MAX_DRAWS && !so; k++) so = shootout(rng, accW, accL, winnerIsA);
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
  // Practically unreachable (a winner who keeps answering nothing): a quit at 0-0 with nothing answered, or 1-0 from
  // one 100-point answer in the first round and nothing else, which the possession rules allow at any length.
  const w = forfeit
    ? { goals: 0, penaltyGoals: 0, totalPoints: 0, correctAnswers: 0 }
    : { goals: 1, penaltyGoals: 0, totalPoints: 100, correctAnswers: 1 };
  const l = { goals: 0, penaltyGoals: 0, totalPoints: 0, correctAnswers: 0 };
  return {
    winnerIsA, decision: forfeit ? 'forfeit' : 'goals', scoreA: winnerIsA ? w : l, scoreB: winnerIsA ? l : w,
    ...(forfeit ? { questionsPlayed: rounds } : {}),
  };
}
