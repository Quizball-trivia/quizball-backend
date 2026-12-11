/**
 * The per-game rating formula, pure and versioned: every receipt stores the version it was computed with, so a later
 * change never rewrites history. Hidden MMR is Elo for 1v1 (a draw is half); visible RP moves by the result against
 * the expected score and is pulled slowly towards the RP its MMR is worth, so it is flat at 50 % wins.
 */
export const FORMULA_VERSION = 1;
export const START_MMR = 1000;
export const PLACEMENT_GAMES = 3;
const K_PLACEMENT = 32;
const K_PLACED = 16;
const RP_AT_START_MMR = 600;
const RP_PER_MMR = 2;
const RESULT_SCALE = 40;
const RESULT_MIN = 5;
const RESULT_MAX = 35;
const DRAW_BONUS = 2;
/** The pull never outweighs a result: it takes at most this much off a win (or adds it to a loss). */
const PULL_MAX = 4;
const PULL = 0.05;
/** The same two people meeting again and again: from this meeting in 24 h on, their RP moves by half. */
export const REPEAT_FROM_MEETING = 3;
export const REPEAT_FACTOR = 0.5;

export type RatedResult = 'win' | 'loss' | 'draw';

export interface RatingState { mmr: number; rp: number; placementPlayed: number }
export interface RatingStep {
  mmr: number;
  rp: number;
  deltaRp: number;
  placementPlayed: number;
  /** 1..PLACEMENT_GAMES while this match was a placement game, else null. */
  placementGameNo: number | null;
}

export const expectedScore = (mmr: number, opponentMmr: number): number => 1 / (1 + 10 ** ((opponentMmr - mmr) / 400));

/** What an MMR is worth in RP: where placement lands a player and where the slow pull leads. */
export const rpFromMmr = (mmr: number): number => Math.max(0, Math.round(RP_AT_START_MMR + (mmr - START_MMR) * RP_PER_MMR));

const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));
const SCORE: Record<RatedResult, number> = { win: 1, draw: 0.5, loss: 0 };

function resultTerm(result: RatedResult, expected: number): number {
  if (result === 'win') return clamp(Math.round(RESULT_SCALE * (1 - expected)), RESULT_MIN, RESULT_MAX);
  if (result === 'loss') return -clamp(Math.round(RESULT_SCALE * expected), RESULT_MIN, RESULT_MAX);
  // A draw is never a loss on its own: at least +1, more against a stronger opponent.
  return clamp(Math.round(RESULT_SCALE * (0.5 - expected)) + DRAW_BONUS, 1, RESULT_MAX);
}

/**
 * One rated result for one side. `opponentMmr` is the opponent's MMR before the match (both sides are stepped from the
 * pre-match values). `repeatFactor` (the same two people meeting again and again) scales everything the match is worth:
 * the hidden MMR step, the RP change (and with it the peak), and, in the settlement, the coins. A consumer of receipts
 * (achievements for wins) must read `repeat_factor` the same way: a result below 1 is not a full win.
 *
 * Worked cases (placed players, equal MMR, RP at what the MMR is worth): win +20, loss −20, draw +2. 1000 v 1200: the
 * weaker side wins +30 / loses −10 / draws +10; the stronger wins +10 / loses −30 / draws +1. A win is always at least
 * +1 and a loss at most −1 whatever the pull; a draw far above the RP its MMR is worth can come to 0 or −1 (the pull),
 * so two equal players drawing forever settle about 40 RP above their MMR's worth instead of climbing.
 */
export function stepRating(state: RatingState, opponentMmr: number, result: RatedResult, repeatFactor = 1): RatingStep {
  const expected = expectedScore(state.mmr, opponentMmr);
  const inPlacement = state.placementPlayed < PLACEMENT_GAMES;
  // The repeat factor reaches the hidden MMR too: two people feeding each other results move nothing in full.
  const k = (inPlacement ? K_PLACEMENT : K_PLACED) * repeatFactor;
  const mmr = state.mmr + k * (SCORE[result] - expected);
  const placementPlayed = inPlacement ? state.placementPlayed + 1 : state.placementPlayed;
  if (inPlacement) {
    // Placement: RP is simply what the MMR is worth (shown once the last placement game is in).
    const rp = rpFromMmr(mmr);
    return { mmr, rp, deltaRp: rp - state.rp, placementPlayed, placementGameNo: placementPlayed };
  }
  const pull = clamp(Math.trunc(PULL * (rpFromMmr(mmr) - state.rp)), -PULL_MAX, PULL_MAX);
  const raw = (resultTerm(result, expected) + pull) * repeatFactor;
  let moved = raw > 0 ? Math.ceil(raw) : Math.floor(raw);
  if (result === 'win') moved = Math.max(1, moved);
  if (result === 'loss') moved = Math.min(-1, moved);
  const rp = Math.max(0, state.rp + moved);
  return { mmr, rp, deltaRp: rp - state.rp, placementPlayed, placementGameNo: null };
}

/** Every formula a stored admission may name: a result is always computed with the version its table was admitted under. */
const FORMULAS: Readonly<Record<number, typeof stepRating>> = { [FORMULA_VERSION]: stepRating };
export const formulaFor = (version: number): typeof stepRating | null => FORMULAS[version] ?? null;

/** Tier names are the ranked ladder's; the thresholds are per game and versioned (v1 is provisional). */
export const TIER_NAMES = ['Academy', 'Youth Prospect', 'Reserve', 'Bench', 'Rotation', 'Starting11', 'Key Player', 'Captain', 'World-Class', 'Legend', 'GOAT'] as const;
export type TierName = (typeof TIER_NAMES)[number];
export const TIER_BANDS_VERSION = 1;
const DEFAULT_THRESHOLDS = [0, 200, 400, 600, 800, 1000, 1200, 1450, 1700, 2000, 2400] as const;

export interface TierBand { tier: TierName; minRp: number }
/** The bands of one game (every game uses the default until its own are set from real results). */
export const tierBands = (_gameKey: string): TierBand[] => TIER_NAMES.map((tier, i) => ({ tier, minRp: DEFAULT_THRESHOLDS[i] }));
export function tierOf(gameKey: string, rp: number): TierName {
  let tier: TierName = TIER_NAMES[0];
  for (const band of tierBands(gameKey)) if (rp >= band.minRp) tier = band.tier;
  return tier;
}
