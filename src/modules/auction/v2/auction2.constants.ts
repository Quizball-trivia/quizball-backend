import { EMOTES } from '../../emotes/emotes.constants.js';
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
/** Once a lot has a bid, every accepted bid gives the table this much (owner 2026-12-20), not the full opening clock. */
export const AUCTION2_RAISE_CLOCK_MS = 6_000;
/** The clock once only two managers are still in the lot (the leader and one rival): a duel needs less time to answer. */
export const AUCTION2_DUEL_CLOCK_MS = 4_000;
/** A manager whose connection is gone does not hold a lot up: his seat folds this soon after the lot opens (or after he drops). */
export const AUCTION2_AWAY_FOLD_MS = 1_500;
/** What a manager can send to the room: three faces and two words everybody has, and the Toxic Cards emotes (sold in the store; see auction2.emotes.ts). */
export const AUCTION2_REACTIONS = ['applause', 'laugh', 'shock', 'overpaid', 'steal', ...EMOTES] as const;
export type Auction2Reaction = (typeof AUCTION2_REACTIONS)[number];
export const AUCTION2_FREE_REACTIONS: readonly Auction2Reaction[] = ['applause', 'laugh', 'shock', 'overpaid', 'steal'];
/** One reaction per manager in this long. */
export const AUCTION2_REACTION_EVERY_MS = 2_000;
/** A squad slot nobody could be bought for plays as a youth player. */
export const AUCTION2_ACADEMY_RATING = 55;
/** Used when a card reaches a match without a rating (content gap, never the norm). */
export const AUCTION2_DEFAULT_RATING = 68;

/** League points. Knockouts (semi-finals, the final) go to penalties when level. */
export const AUCTION2_POINTS = { win: 3, draw: 1 } as const;
/** Neutral-venue goals at level strength, and the most a dominant side is expected to score. */
export const AUCTION2_MATCH_GOALS = { base: 1.25, cap: 3.2 } as const;

/** How long a settled lot stays on screen (rating reveal for a sale; for a lot nobody bid on, who paid for it) before the next one opens. */
export const AUCTION2_LOT_RESULT_MS = { sold: 2_000, assigned: 2_000, unsold: 2_600 } as const;

/**
 * How often the last manager who needs a line gets a star for the minimum price when one is drawn for him (owner
 * 2026-12-25: it may happen, but rarely). Drawn blind it came to about one a match.
 */
export const AUCTION2_LAST_BUYER_STAR_CHANCE = 0.2;
/**
 * Once a line has no more than one slot a seat to fill, how often a plain card drawn for it gives way to a star still
 * in the deck, so a match shows as many stars as before and the table bids for them.
 */
export const AUCTION2_LATE_STAR_CHANCE = 0.3;

/**
 * The last deal (owner 2026-12-30): the last manager of a line chooses between a player he sees, at a real price, and a
 * mystery player for the minimum price with two very general clues.
 */
export const AUCTION2_LAST_DEAL = {
  /** Time to read two cards and choose. When it runs out the mystery player is his. */
  clockMs: 12_000,
  /** The chosen card is turned over, then the other one is shown. */
  resultMs: 5_000,
  /** The named player comes from this best share of the players left in the line. */
  namedShare: 0.6,
  /** The mystery player comes from this weakest share of the plain ones, and this often he is a star instead. */
  mysteryShare: 0.6,
  mysteryStarChance: 0.05,
  /** How far a price may lie from the market's, either way. */
  priceSwing: 0.18,
} as const;

/**
 * The silent auction (owner 2026-12-25): two lots a match, never of the same line, on which every manager writes one number, unseen by the
 * others; all are shown at once and the highest takes the player for what he wrote.
 */
export const AUCTION2_SILENT = {
  /** Only a player this good is worth it. */
  minRating: 84,
  /** "Silent auction": the announcement on every screen before the numbers are written. */
  introMs: 3_500,
  /** The time to write a number, once it is over. */
  writeMs: 15_000,
  /** The settled lot stays longer: the numbers turn over, then the winner, then the hammer. */
  resultMs: 6_500,
  /** How many a match has. */
  perMatch: 2,
  /**
   * When: each is drawn for a line of its own (defenders, midfielders or forwards), at a random point between these
   * shares of that line's signings; it then waits for the next good player. Early among the forwards, so there is an
   * auction left after it.
   */
  lines: { DEF: { from: 0.05, to: 0.7 }, MID: { from: 0, to: 0.7 }, FWD: { from: 0, to: 0.35 } },
  /** Among the forwards it is not held at all once this share of them has been signed. */
  forwardsUntil: 0.5,
  /** Lots between one and the next, at the least. */
  apart: 8,
  /** It is held only while three managers (all of a smaller table) need the player and can still put this share of the starting money on him. */
  rivals: 3,
  /** From this share of a line's signings on, two such managers are enough. */
  lastCall: { DEF: 0.7, MID: 0.6, FWD: 0.35 },
  rivalMoney: 0.05,
} as const;

/** Breathing room between "match found" and the first lot. */
export const AUCTION2_FIRST_LOT_DELAY_MS = 5_000;
/** A friendly table of up to four: the managers are introduced, as in ranked, for this long (its page opens from the room first). */
export const AUCTION2_FRIENDLY_INTRO_MS = 7_000;
/** The most managers the introduction has room for. */
export const AUCTION2_INTRO_MAX_SEATS = 4;

/**
 * The league and final are computed in one go, then replayed on every screen
 * to this timetable, measured from `tournamentStartedAt`. Each manager watches
 * his own game of a matchday on the pitch; everyone watches the final. The
 * match closes (rewards, history) when the timetable ends.
 *
 * A match writes the timetable it started its league with into its own state (`timeline`), so a deploy that changes
 * these numbers never moves a league that is already being shown.
 */
export interface Auction2Timeline {
  /** The finished squads side by side, then (its last `marketMs`) the market report: the steals and the flops. */
  introMs: number;
  marketMs: number;
  /** One league matchday: ninety minutes on the pitch. */
  matchdayMs: number;
  /** The league table after each matchday. */
  tableMs: number;
  /** The team talk: from this matchday's table on, before every match still to come (the final too), the managers may change their tactic. */
  changeAfterMatchday: number;
  /** A talk after every matchday from there on, not only that one. */
  changeEvery: boolean;
  /** How long each talk stays open. */
  changeMs: number;
  /** The January transfer window: the talk between the two rounds of a home-and-away league lasts this long instead. */
  transferMs: number;
  /** Both semi-finals at once (five or six managers): each manager watches his own, like a matchday. */
  semiMs: number;
  /** The final. */
  finalMs: number;
  /** Added only when the final goes to penalties. */
  shootoutMs: number;
  /**
   * The break in the middle of the semi-finals and of the final, in which the managers playing them may change their tactic.
   * Only on a match of the chance engine, which can play a second half again. Absent: no break.
   */
  halfTimeMs?: number;
  /** Champion, player of the tournament, top scorer, golden glove: how long they are shown before the match closes. */
  awardsMs: number;
  /** How fast a friendly table's host has set the league to play: the lengths above are already the shorter ones. Absent: 1. */
  speed?: number;
}

/**
 * Since 2026-12-24: the team talk is 10 s (7 was too short to read the opponent and choose), and the match closes as
 * soon as the final is over, so the closing screen has its buttons and its rewards at once (it used to hold 14 s).
 */
export const AUCTION2_TOURNAMENT_TIMELINE: Auction2Timeline = {
  introMs: 26_000,
  marketMs: 12_000,
  // (The first few seconds of a match are the kick-off: both tactics, and who has the edge.)
  matchdayMs: 42_000,
  tableMs: 7_000,
  changeAfterMatchday: 1,
  changeEvery: true,
  changeMs: 10_000,
  transferMs: 30_000,
  semiMs: 44_000,
  finalMs: 64_000,
  shootoutMs: 40_000,
  awardsMs: 0,
};

/** The half-time break of the semi-finals and the final: a look at the first half, and about ten seconds to choose. */
export const AUCTION2_HALF_TIME_MS = 12_000;
/** How much of a match's time its first half takes when there is a break in the middle. */
export const AUCTION2_FIRST_HALF = 0.5;

/** The timetable of a league that started before timetables were written into the match (before 2026-12-24). */
export const AUCTION2_TIMELINE_LEGACY: Auction2Timeline = { ...AUCTION2_TOURNAMENT_TIMELINE, matchdayMs: 40_000, semiMs: 40_000, finalMs: 60_000, changeMs: 7_000, awardsMs: 14_000 };

/** The timetable a match's league runs on: its own; the old one for a league that started without; today's before the league. */
export function auction2TimelineOf(state: { timeline?: Auction2Timeline; tournamentStartedAt?: string | null }): Auction2Timeline {
  return state.timeline ?? (state.tournamentStartedAt ? AUCTION2_TIMELINE_LEGACY : AUCTION2_TOURNAMENT_TIMELINE);
}

/** What the transfer window adds to the talk it replaces (none when the league has no window). */
const transferExtraMs = (transferAfter: number | null | undefined, t: Auction2Timeline): number => (
  transferAfter ? t.transferMs - t.changeMs : 0
);

/**
 * Start of the replay to the end of the awards. `transferAfter`: the matchday whose talk is the transfer window
 * (auction2TransferMatchday), or null.
 */
export function auction2TournamentDurationMs(leagueMatchdays: number, finalOnPenalties = false, transferAfter: number | null = null, semis = false, semisOnPenalties = false, t: Auction2Timeline = AUCTION2_TOURNAMENT_TIMELINE): number {
  // A semi-final level after ninety minutes has its shootout played out (both at once) before the final.
  return t.introMs + (t.matchdayMs + t.tableMs) * leagueMatchdays + auction2ChangeWindows(leagueMatchdays, t) * t.changeMs
    + (semis ? t.semiMs + (t.halfTimeMs ?? 0) + (semisOnPenalties ? t.shootoutMs : 0) : 0) + t.finalMs + (t.halfTimeMs ?? 0)
    + (finalOnPenalties ? t.shootoutMs : 0) + t.awardsMs + transferExtraMs(transferAfter, t);
}

/** How many team talks a league of this many matchdays has: one after every matchday's table from the first one named. */
export function auction2ChangeWindows(leagueMatchdays: number, t: Auction2Timeline = AUCTION2_TOURNAMENT_TIMELINE): number {
  return Math.max(0, leagueMatchdays - t.changeAfterMatchday + 1);
}

/** When the talk after this matchday's table opens and closes, in milliseconds after the replay started. */
export function auction2ChangeWindowMs(
  matchday: number = AUCTION2_TOURNAMENT_TIMELINE.changeAfterMatchday,
  transferAfter: number | null = null,
  t: Auction2Timeline = AUCTION2_TOURNAMENT_TIMELINE
): { opensMs: number; closesMs: number } {
  // A talk after the transfer window opens that much later; the window itself stays open longer.
  const opensMs = t.introMs + (t.matchdayMs + t.tableMs) * matchday + t.changeMs * (matchday - t.changeAfterMatchday)
    + (transferAfter && matchday > transferAfter ? transferExtraMs(transferAfter, t) : 0);
  return { opensMs, closesMs: opensMs + (transferAfter === matchday ? t.transferMs : t.changeMs) };
}

/** When the half-time break of the semi-finals or the final opens and closes, in milliseconds after the replay started. */
export function auction2HalfTimeWindowMs(
  stage: 'semi' | 'final',
  leagueMatchdays: number,
  options: { transferAfter?: number | null; semis?: boolean; semisOnPenalties?: boolean },
  t: Auction2Timeline
): { opensMs: number; closesMs: number } {
  const league = auction2ChangeWindowMs(leagueMatchdays, options.transferAfter ?? null, t).closesMs;
  const halfTimeMs = t.halfTimeMs ?? 0;
  const opensMs = stage === 'semi'
    ? league + t.semiMs * AUCTION2_FIRST_HALF
    : league + (options.semis ? t.semiMs + halfTimeMs + (options.semisOnPenalties ? t.shootoutMs : 0) : 0) + t.finalMs * AUCTION2_FIRST_HALF;
  return { opensMs, closesMs: opensMs + halfTimeMs };
}

/** The speeds the host of a friendly table can play the league at. Ranked always plays at 1. */
export const AUCTION2_LEAGUE_SPEEDS = [1, 2, 3] as const;
/** However fast the league plays, a table or an intro stays long enough to be read. */
const SHORTEST_READ_MS = 3_500;

/** The timetable at another speed: the matches and the screens between them, never the time a manager has to choose. */
export function auction2TimelineAtSpeed(speed: number): Auction2Timeline {
  const base = AUCTION2_TOURNAMENT_TIMELINE;
  const played = (ms: number) => Math.round(ms / speed);
  const read = (ms: number) => Math.max(Math.min(ms, SHORTEST_READ_MS), played(ms));
  const marketMs = read(base.marketMs);
  return {
    ...base,
    introMs: read(base.introMs - base.marketMs) + marketMs, marketMs,
    matchdayMs: played(base.matchdayMs), tableMs: read(base.tableMs),
    semiMs: played(base.semiMs), finalMs: played(base.finalMs), shootoutMs: played(base.shootoutMs),
    ...(speed === 1 ? {} : { speed }),
  };
}

/** Every part of the replay in order, with its length. */
function auction2Stages(
  leagueMatchdays: number,
  options: { finalOnPenalties?: boolean; transferAfter?: number | null; semis?: boolean; semisOnPenalties?: boolean },
  t: Auction2Timeline
): number[] {
  const stages = [t.introMs - t.marketMs, t.marketMs];
  for (let matchday = 1; matchday <= leagueMatchdays; matchday++) {
    stages.push(t.matchdayMs, t.tableMs);
    if (matchday >= t.changeAfterMatchday) stages.push(options.transferAfter === matchday ? t.transferMs : t.changeMs);
  }
  // Two halves and the break between them, which is as long at every speed.
  const halves = (ms: number) => [ms * AUCTION2_FIRST_HALF, t.halfTimeMs ?? 0, ms * (1 - AUCTION2_FIRST_HALF)];
  if (options.semis) stages.push(...halves(t.semiMs), options.semisOnPenalties ? t.shootoutMs : 0);
  stages.push(...halves(t.finalMs), options.finalOnPenalties ? t.shootoutMs : 0, t.awardsMs);
  return stages;
}

/** The same moment of the replay on another timetable: as far into the same part as it is now. */
export function auction2ElapsedAt(
  elapsedMs: number,
  leagueMatchdays: number,
  options: { finalOnPenalties?: boolean; transferAfter?: number | null; semis?: boolean; semisOnPenalties?: boolean },
  from: Auction2Timeline,
  to: Auction2Timeline
): number {
  const before = auction2Stages(leagueMatchdays, options, from);
  const after = auction2Stages(leagueMatchdays, options, to);
  let left = Math.max(0, elapsedMs);
  let at = 0;
  for (let index = 0; index < before.length; index++) {
    if (left < before[index]) return Math.round(at + (left / before[index]) * after[index]);
    left -= before[index];
    at += after[index];
  }
  return Math.round(at + left);
}

/**
 * The January transfer window: after the last matchday of the first round of a home-and-away league (six managers
 * or fewer: everyone meets twice). Null for a single round, which has no halfway point.
 */
export function auction2TransferMatchday(seatCount: number, rounds: 1 | 2 = auction2DefaultFormat(seatCount).rounds): number | null {
  // An odd table sits one squad out each matchday, so its first round has as many matchdays as squads.
  return seatCount >= 2 && rounds === 2 ? (seatCount % 2 === 0 ? seatCount - 1 : seatCount) : null;
}

/**
 * How the tournament after the auction is played: the league once or home and away, then semi-finals (1st v 4th,
 * 2nd v 3rd) or straight to the final. A friendly room's host may choose (owner 12-21); ranked always plays the
 * default for its table.
 */
export interface Auction2Format { rounds: 1 | 2; semis: boolean }

/** Up to six squads meet home and away (ranked: four, then the final); five or six also play semi-finals. */
export function auction2DefaultFormat(seatCount: number): Auction2Format {
  return { rounds: seatCount <= 6 ? 2 : 1, semis: seatCount >= 5 && seatCount <= 6 };
}

/** A table's format: the host's choice where there is one, else the default. Semi-finals need four squads. */
export function auction2FormatOf(seatCount: number, chosen?: Partial<Auction2Format> | null): Auction2Format {
  const fallback = auction2DefaultFormat(seatCount);
  return { rounds: chosen?.rounds ?? fallback.rounds, semis: (chosen?.semis ?? fallback.semis) && seatCount >= 4 };
}

/** Added to the pre-match sequence: the time each manager has to pick a formation before the first lot. */
export const AUCTION2_FORMATION_PICK_MS = 15_000;
/**
 * The table settles its pack by blocking (auction2.pack-draft): at most `blockers` managers each block one. `gapMs`: a
 * block is seen before the next clock starts. `revealMs`: the pack left over is shown before the formations. `awayMs`: how long the table waits for a manager
 * whose connection is gone.
 */
export const AUCTION2_PACK_DRAFT = { blockers: 4, turnMs: 10_000, gapMs: 900, revealMs: 3_000, botMinMs: 1_700, botMaxMs: 7_000, awayMs: 3_000 } as const;
/** Once every manager has locked a formation in, the first lot opens this soon instead of waiting the clock out. */
export const AUCTION2_FORMATION_READY_LEAD_MS = 1_500;

/** Between the last lot and the league: the time to set the lineup and choose a tactic. Ends early once every manager is ready. */
export const AUCTION2_TACTICS_MS = 90_000;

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
  /**
   * Spectacular goals (bicycle kick, solo run, chip, screamer, volley, curler): the chance at a rating of 75 or less, what
   * each rating point above adds, and the most it can be. They belong to midfielders and forwards, and above all to the
   * star of the squad (its best midfielder or forward): his chance is `star` times that, everybody else's `others` times.
   */
  special: { base: 0.02, perPoint: 0.015, cap: 0.25, soloFrom: 80, chipFrom: 78, curlerFrom: 80, star: 1.7, others: 0.6 },
  /** A goal the chance engine scored from distance is a rare thing already: how often it is one to remember, by the star and by anyone else. */
  fromDistance: { star: 0.8, others: 0.4 },
  /** A penalty scored with a chip down the middle, and a free kick bent into the top corner: by the star, and by anyone else. */
  panenka: { star: 0.12, others: 0.03 },
  topCorner: { star: 0.6, others: 0.25 },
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

/**
 * Tactics (owner 2026-12-20). The lean alone is worth nothing either way: aggressive +3 attack and −3.25 defence (counter
 * the reverse) is level in attack power plus defence power. The match-up is the trade-off: the side whose tactic beats the
 * other's gains `matchup` (+1 attack, +0.6 defence, about 1 point), the beaten side loses as much, so reading the
 * opponent right is worth about 2 points against him, as much as a manager's style.
 */
export const AUCTION2_TACTIC_EFFECT = { shift: 3, shiftDefence: 3.25, matchupAttack: 1, matchupDefence: 0.6 } as const;

/** Auction 2.0's luck: the per-match swing in rating points (owner 2026-12-20: 7 → 6; Draft keeps its own). */
export const AUCTION2_SWING = 6;
