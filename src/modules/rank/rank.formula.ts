/**
 * The per-game rating: Elo, pure and versioned. One number per player and game, shown as it is (`rp` and `mmr` hold the
 * same Elo). What a match is worth is worked out when its table forms, one value per finishing place, shown to the
 * player and applied as shown: `stakesFor` is the only place a rating change is decided.
 */
export const FORMULA_VERSION = 2;
export const START_MMR = 1000;
export const ELO_FLOOR = 100;
export const PLACEMENT_GAMES = 3;
const K_PLACEMENT = 64;
const K_PLACED = 40;
/** From this Elo on results move a player less (the top settles). */
const K_TOP_FROM = 1900;
const K_TOP = 24;
/** The same two people meeting again and again: from this meeting in 24 h on, a match is worth half. */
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

/**
 * The Elo gap that makes a win ten times likelier than a loss. Auction has more luck (the cards that come up, the
 * tournament): the best possible manager wins far less often than in a 1v1, so there the same gap says less.
 */
const ELO_SCALE = 400;
const GAME_ELO_SCALE: Readonly<Record<string, number>> = { auction: 1000 };
export const eloScaleOf = (gameKey: string): number => GAME_ELO_SCALE[gameKey] ?? ELO_SCALE;

export const expectedScore = (mmr: number, opponentMmr: number, scale = ELO_SCALE): number => 1 / (1 + 10 ** ((opponentMmr - mmr) / scale));

const kOf = (seat: { mmr: number; placementPlayed: number; bot?: boolean }): number => {
  // A computer seat moves like a placed player: its rating starts where it belongs.
  if (!seat.bot && seat.placementPlayed < PLACEMENT_GAMES) return K_PLACEMENT;
  return seat.mmr >= K_TOP_FROM ? K_TOP : K_PLACED;
};

/**
 * What each finishing place is worth to one seat: `[win, loss]` at a table of two, `[1st, 2nd, 3rd, 4th]` at four. Every
 * rival is a pair of its own and the pairs share one K, so a table of four moves as much as a 1v1.
 *
 * Placed, all equal: ±20 at two seats, +20 / +7 / −7 / −20 at four. 1000 against 1400: +36 / −4; the 1400 side +4 / −36.
 */
export function stakesFor(seat: { mmr: number; placementPlayed: number; bot?: boolean }, rivalMmrs: readonly number[], repeatFactor = 1, scale = ELO_SCALE): number[] {
  const rivals = rivalMmrs.length;
  const expected = rivalMmrs.reduce((sum, mmr) => sum + expectedScore(seat.mmr, mmr, scale), 0);
  const k = (kOf(seat) * repeatFactor) / rivals;
  return Array.from({ length: rivals + 1 }, (_, i) => {
    const step = Math.round(k * (rivals - i - expected));
    // Winning the table always gains and coming last always costs, however uneven it was.
    if (i === 0) return Math.max(1, step);
    if (i === rivals) return Math.min(-1, step);
    return step + 0;
  });
}

/**
 * The stakes as the seat will feel them: nobody falls through the floor. Kept apart from the pinned ones, which stay
 * whole, so a shared place or a draw is worked out first and only then meets the floor (applyStake clamps it there).
 */
export function shownStakes(stakes: readonly number[], mmr: number): number[] {
  const room = Math.max(0, Math.round(mmr) - ELO_FLOOR);
  return stakes.map((v) => Math.max(v, -room) + 0);
}

/** The value of finishing `place` (1 = first) level with `tied` seats in all: level seats share their places' values. */
export function stakeOf(stakes: readonly number[], place: number, tied = 1): number {
  const shared = stakes.slice(place - 1, place - 1 + tied);
  return shared.length === 0 ? 0 : Math.round(shared.reduce((sum, v) => sum + v, 0) / shared.length) + 0;
}

/** What a draw is worth at a table of two (with `mmr`: as the seat will feel it). */
export const drawStake = (stakes: readonly number[], mmr = Infinity): number => shownStakes([stakeOf(stakes, 1, 2)], mmr)[0];

export function applyStake(state: RatingState, delta: number): RatingStep {
  const before = Math.round(state.rp);
  const elo = Math.max(ELO_FLOOR, before + delta);
  const inPlacement = state.placementPlayed < PLACEMENT_GAMES;
  const placementPlayed = inPlacement ? state.placementPlayed + 1 : state.placementPlayed;
  return { mmr: elo, rp: elo, deltaRp: elo - before, placementPlayed, placementGameNo: inPlacement ? placementPlayed : null };
}

/** Admissions this build can settle. (One from before Elo carries no stakes: they are worked out when it settles.) */
export const canSettle = (version: number): boolean => version === 1 || version === FORMULA_VERSION;

/** Tier names are the ranked ladder's; the thresholds are per game and versioned (provisional until real results). */
export const TIER_NAMES = ['Academy', 'Youth Prospect', 'Reserve', 'Bench', 'Rotation', 'Starting11', 'Key Player', 'Captain', 'World-Class', 'Legend', 'GOAT'] as const;
export type TierName = (typeof TIER_NAMES)[number];
export const TIER_BANDS_VERSION = 2;
const DEFAULT_THRESHOLDS = [0, 800, 900, 1000, 1100, 1200, 1300, 1425, 1550, 1700, 1900] as const;

export interface TierBand { tier: TierName; minRp: number }
/** The bands of one game (every game uses the default until its own are set from real results). */
export const tierBands = (_gameKey: string): TierBand[] => TIER_NAMES.map((tier, i) => ({ tier, minRp: DEFAULT_THRESHOLDS[i] }));
export function tierOf(gameKey: string, rp: number): TierName {
  let tier: TierName = TIER_NAMES[0];
  for (const band of tierBands(gameKey)) if (rp >= band.minRp) tier = band.tier;
  return tier;
}
