import type { AuctionPlayer } from '../auction.types.js';
import {
  AUCTION2_BID_STEP,
  AUCTION2_DEFAULT_RATING,
  AUCTION2_MIN_PLAYER_COST,
} from './auction2.constants.js';
import { canRaise, emptySlotsOf, isLiveBidder, maxBidFor, minBidFor, reserveFor } from './auction2.rules.js';
import type { Auction2LotState, Auction2MatchState } from './auction2.types.js';

/**
 * How a bot seat bids on the open clock. Pure and deterministic: the same
 * state gives the same decision, so a timer that fires twice, or on another
 * replica, cannot make a bot do two different things.
 *
 * A bot does not get to use the hidden rating as it is. Like a human who only
 * sees a name and a face, it works from an ESTIMATE: the true rating plus an
 * error fixed for that bot and that player, larger for a weaker bot.
 *
 * It then prices the player from its own squad's point of view: the money it
 * has above its reserve, spread over its empty slots, scaled up for a star and
 * down for a squad filler. That is its limit for the lot; it opens well below
 * it and raises in jumps, so a fight between bots takes a few bids, not fifty.
 */

const MIN_PRICE_MULTIPLIER = 0.12;

/**
 * What a better manager does differently: it knows the players better, keeps its money for the stars instead of
 * overpaying for squad players, and its prices swing less with its mood. Skill 0.5 is the middle of the field.
 */
function styleOf(skill: number) {
  const above = Math.max(0, skill - 0.5);
  const below = Math.max(0, 0.5 - skill);
  return {
    /** The estimate is at most this many rating points off. */
    error: Math.max(0.5, 5 + below * 18 - above * 9),
    /** A "par" player: one it pays exactly its average money-per-slot for. */
    par: 79 + above * 9.5,
    /** Rating points for the price it will pay to roughly e-fold. */
    priceScale: 5.5 + below * 8,
    maxMultiplier: 4.5 + above * 5,
    /** Never more than this share of everything it has on one player. */
    budgetShare: 0.4 + above * 0.4,
    /** Some bots are tight, some loose, the same way for the whole match: ± this. */
    temperament: 0.2 - above * 0.3,
  };
}

/** The bidding skill that earns an Elo in Auction (simulated tables of four; nobody gets further than the last step). */
const SKILL_AT_ELO = [[500, 0.05], [600, 0.15], [800, 0.35], [900, 0.43], [1000, 0.5], [1100, 0.533], [1300, 0.6], [1450, 0.7], [1550, 0.8], [1900, 0.97]] as const;
export function auctionSkillAtElo(elo: number): number {
  const next = SKILL_AT_ELO.findIndex(([at]) => elo <= at);
  if (next === 0) return SKILL_AT_ELO[0][1];
  if (next < 0) return SKILL_AT_ELO[SKILL_AT_ELO.length - 1][1];
  const [fromElo, from] = SKILL_AT_ELO[next - 1];
  const [toElo, to] = SKILL_AT_ELO[next];
  return from + ((elo - fromElo) / (toElo - fromElo)) * (to - from);
}

export type Auction2BotDecision =
  | { action: 'bid'; amount: number; delayMs: number }
  /** The price has passed what this bot would pay: it drops out, so the lot can close without running the clock down. */
  | { action: 'out'; delayMs: number }
  | { action: 'wait' };

/** FNV-1a → [0, 1). Stable across processes; no crypto needed for a bot's mood. */
export function botUnit(...parts: (string | number)[]): number {
  let hash = 0x811c9dc5;
  const text = parts.join('|');
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  // One avalanche round: FNV alone leaves close inputs with close outputs.
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x2c1b3c6d);
  hash ^= hash >>> 12;
  return (hash >>> 0) / 0x1_0000_0000;
}

function skillOf(seat: AuctionPlayer): number {
  return Math.max(0, Math.min(1, seat.botProfile?.baseSkill ?? 0.4));
}

/** The rating this bot believes the player has. */
export function botEstimatedRating(matchId: string, seat: AuctionPlayer, lot: Auction2LotState): number {
  // A manager has no rating: every bot sees roughly the same appeal in him, somewhere around a good player's.
  const rating = lot.positionGroup === 'MGR'
    ? 76 + 8 * botUnit(matchId, lot.footballer.id, 'appeal')
    : lot.footballer.rating ?? AUCTION2_DEFAULT_RATING;
  const draw = botUnit(matchId, seat.seatId, lot.footballer.id, 'estimate') * 2 - 1;
  // Everybody knows what a superstar is worth; it is the lesser-known footballer people misjudge.
  const fame = Math.max(0, Math.min(1, (rating - 70) / 20));
  return rating + draw * styleOf(skillOf(seat)).error * (1.35 - 0.85 * fame);
}

/** The most this bot will pay for the lot, in whole bid steps; 0 when it does not want him at any legal price. */
export function botLimit(state: Auction2MatchState, seat: AuctionPlayer, lot: Auction2LotState): number {
  const emptySlots = emptySlotsOf(seat);
  if (emptySlots <= 0) return 0;
  const spare = Math.max(0, seat.budget - reserveFor(emptySlots));
  const perSlot = spare / emptySlots;
  const style = styleOf(skillOf(seat));
  const estimate = botEstimatedRating(state.matchId, seat, lot);
  const multiplier = Math.max(
    MIN_PRICE_MULTIPLIER,
    Math.min(style.maxMultiplier, Math.exp((estimate - style.par) / style.priceScale))
  );
  const temperament = 1 + style.temperament * (botUnit(state.matchId, seat.seatId, 'temperament') * 2 - 1);
  const wanted = AUCTION2_MIN_PLAYER_COST + perSlot * multiplier * temperament;
  const capped = Math.min(wanted, maxBidFor(seat), Math.max(AUCTION2_MIN_PLAYER_COST, seat.budget * style.budgetShare));
  return Math.floor(capped / AUCTION2_BID_STEP) * AUCTION2_BID_STEP;
}

export interface Auction2BotTiming {
  /** Shortest and longest "thinking" pause before a bid. */
  minDelayMs: number;
  maxDelayMs: number;
}

export const AUCTION2_BOT_TIMING: Auction2BotTiming = { minDelayMs: 900, maxDelayMs: 3_600 };

export function decideAuction2Bot(
  state: Auction2MatchState,
  seatId: string,
  timing: Auction2BotTiming = AUCTION2_BOT_TIMING
): Auction2BotDecision {
  const lot = state.currentLot;
  if (state.phase !== 'bidding' || !lot || lot.resolution !== null) return { action: 'wait' };
  const seat = state.seats.find((entry) => entry.seatId === seatId);
  if (!seat || !seat.isBot || !isLiveBidder(seat, lot)) return { action: 'wait' };
  if (lot.highestBidderSeatId === seatId) return { action: 'wait' };

  const turn = lot.bids.length;
  const mood = (salt: string) => botUnit(state.matchId, seatId, lot.lotId, turn, salt);
  const floor = minBidFor(lot);
  const limit = botLimit(state, seat, lot);
  if (limit < floor || !canRaise(seat, lot)) {
    // Somebody is leading at a price this bot will not beat: say so, a little quicker than it bids.
    if (!lot.highestBidderSeatId) return { action: 'wait' };
    const outDelayMs = Math.round((timing.minDelayMs + (timing.maxDelayMs - timing.minDelayMs) * mood('out')) * 0.6);
    return { action: 'out', delayMs: outDelayMs };
  }

  let amount: number;
  if (!lot.highestBidderSeatId) {
    // Nobody has bid. A bot that barely wants the player lets the table speak first, half the time.
    if (limit <= AUCTION2_MIN_PLAYER_COST * 2 && mood('open') < 0.5) return { action: 'wait' };
    // Open somewhere between a fifth and a half of the limit.
    amount = limit * (0.2 + 0.3 * mood('opening'));
  } else {
    // Raise by a quarter to a half of what is left between the bid and the limit.
    amount = lot.highestBid + (limit - lot.highestBid) * (0.25 + 0.25 * mood('raise'));
  }
  amount = Math.round(amount / AUCTION2_BID_STEP) * AUCTION2_BID_STEP;
  amount = Math.max(floor, Math.min(limit, amount));
  // Close enough to the limit that another round would be a €1M shuffle: go straight to it.
  if (limit - amount <= AUCTION2_BID_STEP * 2) amount = limit;

  const delayMs = Math.round(timing.minDelayMs + (timing.maxDelayMs - timing.minDelayMs) * mood('delay'));
  return { action: 'bid', amount, delayMs };
}
