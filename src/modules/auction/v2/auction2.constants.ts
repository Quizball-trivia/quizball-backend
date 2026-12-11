import { AUCTION2_FORMATION, AUCTION2_FORMATIONS } from '../auction.constants.js';

/**
 * Auction 2.0: four managers each buy an 11-player squad on an open clock, then
 * the four squads play a simulated league and the top two meet in a final.
 */
export const AUCTION2_SEAT_COUNT = 4;
export const AUCTION2_SQUAD_SIZE = 11;
export { AUCTION2_FORMATION, AUCTION2_FORMATIONS };

export const AUCTION2_STARTING_BUDGET = 300_000_000;
/**
 * 1% of the budget. It is at once the lowest legal bid, the price of a signing
 * nobody bid for, the amount reserved for every empty slot, and the no-bid penalty —
 * one number, so the reserve always covers exactly what a squad still needs.
 */
export const AUCTION2_MIN_PLAYER_COST = 3_000_000;
/** Bids are whole millions; a raise must beat the standing bid by at least this. */
export const AUCTION2_BID_STEP = 1_000_000;
/** Open clock: every accepted bid resets it. */
export const AUCTION2_BID_CLOCK_MS = 10_000;
/**
 * A player goes to a manager without a bid in one case only: he is the last
 * manager who still needs the position. This is not that case but the guard
 * behind it, for a table that has stopped playing: after this many lots in a
 * row with no bid at all (two minutes of silence from every manager) the next
 * one is assigned at the minimum price, or the auction would run through the
 * whole pack before it ended. A table that is bidding never reaches it.
 */
export const AUCTION2_MAX_CONSECUTIVE_UNSOLD = 12;

/** A squad slot nobody could be bought for plays as a youth player. */
export const AUCTION2_ACADEMY_RATING = 55;
/** Used when a card reaches a match without a rating (content gap, never the norm). */
export const AUCTION2_DEFAULT_RATING = 68;

/** League: every pair meets once. Final: 1st v 2nd, penalties if level. */
export const AUCTION2_POINTS = { win: 3, draw: 1 } as const;
/** Neutral-venue goals at level strength, and the most a dominant side is expected to score. */
export const AUCTION2_MATCH_GOALS = { base: 1.25, cap: 3.2 } as const;

/** How long a settled lot stays on screen (rating reveal for a sale) before the next one opens. */
export const AUCTION2_LOT_RESULT_MS = { sold: 3_500, assigned: 3_000, unsold: 2_500 } as const;

/** Breathing room between "match found" and the first lot. */
export const AUCTION2_FIRST_LOT_DELAY_MS = 5_000;

/**
 * The league and final are computed in one go, then replayed on every screen
 * to this timetable, measured from `tournamentStartedAt`. Each manager watches
 * his own game of a matchday on the pitch; everyone watches the final. The
 * match closes (rewards, history) when the timetable ends.
 */
export const AUCTION2_TOURNAMENT_TIMELINE = {
  /** The four finished squads side by side. */
  introMs: 14_000,
  /** One league matchday: ninety minutes on the pitch. */
  matchdayMs: 40_000,
  /** The league table after each matchday. */
  tableMs: 7_000,
  /** The team talk: from this matchday's table on, before every match still to come (the final too), the managers may change their tactic. */
  changeAfterMatchday: 1,
  /** A talk after every matchday from there on, not only that one. */
  changeEvery: true,
  /** How long each talk stays open. */
  changeMs: 7_000,
  /** The final. */
  finalMs: 60_000,
  /** Added only when the final goes to penalties. */
  shootoutMs: 40_000,
  /** Champion, player of the tournament, top scorer, golden glove. */
  awardsMs: 14_000,
} as const;

/** Start of the replay to the end of the awards. */
export function auction2TournamentDurationMs(leagueMatchdays: number, finalOnPenalties = false): number {
  const t = AUCTION2_TOURNAMENT_TIMELINE;
  return t.introMs + (t.matchdayMs + t.tableMs) * leagueMatchdays + auction2ChangeWindows(leagueMatchdays) * t.changeMs + t.finalMs
    + (finalOnPenalties ? t.shootoutMs : 0) + t.awardsMs;
}

/** How many team talks a league of this many matchdays has: one after every matchday's table from the first one named. */
export function auction2ChangeWindows(leagueMatchdays: number): number {
  return Math.max(0, leagueMatchdays - AUCTION2_TOURNAMENT_TIMELINE.changeAfterMatchday + 1);
}

/** When the talk after this matchday's table opens and closes, in milliseconds after the replay started. */
export function auction2ChangeWindowMs(matchday: number = AUCTION2_TOURNAMENT_TIMELINE.changeAfterMatchday): { opensMs: number; closesMs: number } {
  const t = AUCTION2_TOURNAMENT_TIMELINE;
  const opensMs = t.introMs + (t.matchdayMs + t.tableMs) * matchday + t.changeMs * (matchday - t.changeAfterMatchday);
  return { opensMs, closesMs: opensMs + t.changeMs };
}

/** Added to the pre-match sequence: the time each manager has to pick a formation before the first lot. */
export const AUCTION2_FORMATION_PICK_MS = 15_000;
/** Once every manager has locked a formation in, the first lot opens this soon instead of waiting the clock out. */
export const AUCTION2_FORMATION_READY_LEAD_MS = 1_500;

/** Between the last lot and the league: the time to choose a tactic. Ends early once every manager is ready. */
export const AUCTION2_TACTICS_MS = 45_000;

export const AUCTION2_TACTICS = ['balanced', 'counter', 'aggressive'] as const;

/**
 * What a tactic does to a side's lines, in rating points. Aggressive trades
 * defence for attack, counter the reverse. Each also has the better of one
 * match-up: aggressive over balanced, balanced over counter, counter over aggressive.
 */
/**
 * The rare moments of a match. None of them can change a score: a reviewed
 * goal always stands, a ruled-out goal is an extra moment that never counted.
 * With about three goals a match, roughly six in ten reviews end in "goal stands".
 */
export const AUCTION2_DRAMA = {
  /** Share of real goals that go to a video review (and stand). */
  goalReviewed: 0.1,
  /** Chance, per side per match, of a goal that the review rules out. */
  goalRuledOut: 0.1,
  /** Share of saved or missed chances that were penalties. */
  penaltyNotScored: 0.01,
  /** A goalkeeper can score only from this minute on, and only when his side is exactly one goal down. */
  keeperFromMinute: 87,
  /** Chance that such a late goal is the goalkeeper's. */
  keeperGoal: 0.25,
  /** Share of goals that fall in added time (45+ or 90+). */
  stoppageGoal: 0.06,
  /** Share of goals put in by a player of the side that concedes. */
  ownGoal: 0.03,
  /** Share of goals that take a deflection on the way in. Cosmetic. */
  deflected: 0.08,
  /** Spectacular goals (bicycle kick, solo run, chip, screamer): the chance at a rating of 75 or less, what each rating point above adds, and the most it can be. */
  special: { base: 0.02, perPoint: 0.015, cap: 0.25, soloFrom: 80, chipFrom: 78 },
  /** A goalkeeper's mistake: the chance against a keeper rated 70 or less, falling to the floor at 85. */
  keeperError: { worst: 0.06, best: 0.01 },
  /** A goal bundled over the line. */
  scramble: 0.04,
  /** Headers: share of corner goals, of a defender's open-play goals, and of everyone else's. */
  header: { corner: 0.7, defender: 0.6, other: 0.15 },
  /** A second meeting that one side lost the first time: this many times the usual fouls. */
  grudgeHeat: 1.3,
  /** A player who scored in his side's previous match is this much likelier to be the scorer of its next goal. */
  hotScorer: 1.25,
} as const;

/**
 * Sendings-off. The only match event decided BEFORE the score, because ten men
 * really are weaker: the side loses `points` in attack and defence, scaled by
 * the share of the match still to play. No suspension follows.
 */
export const AUCTION2_RED = { chance: 0.05, secondYellowShare: 0.4, points: 5, fromMinute: 20, toMinute: 85 } as const;

export const AUCTION2_TACTIC_EFFECT = { shift: 3, matchupAttack: 2, matchupDefence: 1 } as const;
