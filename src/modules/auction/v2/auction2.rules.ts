import { getEmptySlots, needsPosition } from '../auction-rules.js';
import type { AuctionFootballer, AuctionPlayer } from '../auction.types.js';
import {
  AUCTION2_BID_STEP,
  AUCTION2_MIN_PLAYER_COST,
} from './auction2.constants.js';
import type { Auction2LotPosition, Auction2LotState, Auction2MatchState } from './auction2.types.js';

/** The match auctions managers and this seat has not got one yet. */
export const needsManager = (seat: AuctionPlayer): boolean => Boolean(seat.needsManager) && !seat.manager;

/** Everything the seat still has to buy: empty squad slots, and the manager. */
export const emptySlotsOf = (seat: AuctionPlayer): number => getEmptySlots(seat.team) + (needsManager(seat) ? 1 : 0);

/** Does the seat still need what this kind of lot offers? */
export const seatNeeds = (seat: AuctionPlayer, position: Auction2LotPosition): boolean => (
  position === 'MGR' ? needsManager(seat) : needsPosition(seat, position)
);

/** What a seat must keep back so every slot still empty can be filled at the minimum price. */
export function reserveFor(emptySlots: number): number {
  return Math.max(0, emptySlots) * AUCTION2_MIN_PLAYER_COST;
}

/**
 * The most a seat may bid on one player: everything except the reserve for the
 * slots that would STILL be empty after winning him. This is what makes an
 * incomplete squad impossible.
 */
export function maxBidFor(seat: AuctionPlayer): number {
  const emptyAfterWin = Math.max(0, emptySlotsOf(seat) - 1);
  return Math.max(0, seat.budget - reserveFor(emptyAfterWin));
}

/** The lowest bid the lot will accept right now. */
export function minBidFor(lot: Pick<Auction2LotState, 'highestBid' | 'highestBidderSeatId'>): number {
  return lot.highestBidderSeatId
    ? lot.highestBid + AUCTION2_BID_STEP
    : AUCTION2_MIN_PLAYER_COST;
}

export function isBidAmountValid(seat: AuctionPlayer, lot: Auction2LotState, amount: number): boolean {
  if (!Number.isSafeInteger(amount) || amount <= 0) return false;
  if (amount % AUCTION2_BID_STEP !== 0) return false;
  return amount >= minBidFor(lot) && amount <= maxBidFor(seat);
}

/** The computer decides for this seat: a bot from the start, or one that took over from a manager who left. */
export const isComputerRun = (seat: Pick<AuctionPlayer, 'isBot' | 'botTakeover'>): boolean => seat.isBot || seat.botTakeover === true;

/** Its manager left and nobody plays it on: it buys nothing more. */
export const isVacant = (seat: Pick<AuctionPlayer, 'forfeited' | 'botTakeover'>): boolean => seat.forfeited === true && seat.botTakeover !== true;

/** Still in the fight for this lot: needed the position, has not dropped out, has not left the match. */
export function isLiveBidder(seat: AuctionPlayer, lot: Auction2LotState): boolean {
  return lot.eligibleSeatIds.includes(seat.seatId)
    && !lot.outSeatIds.includes(seat.seatId)
    && !isVacant(seat)
    && seatNeeds(seat, lot.positionGroup);
}

/** Can this seat place a bid that beats the standing one? */
export function canRaise(seat: AuctionPlayer, lot: Auction2LotState): boolean {
  return maxBidFor(seat) >= minBidFor(lot);
}

/**
 * What a seat loses when a lot it needed goes unsold: the minimum price, taken
 * only from credits ABOVE the reserve for all its empty slots, so it can never
 * cost a seat a squad place. A seat that cannot pay it in full cannot pass: the
 * lot is assigned to it instead (see the engine).
 */
export function noBidPenaltyFor(seat: AuctionPlayer): number {
  const spare = seat.budget - reserveFor(emptySlotsOf(seat));
  return Math.max(0, Math.min(AUCTION2_MIN_PLAYER_COST, spare));
}

/** One card, one identity across locales and variants. */
export function cardKeyOf(footballer: AuctionFootballer): string {
  return footballer.clueCardId ?? footballer.id;
}

/** Who runs a friendly table: its host, or the next person at it once he has left. Nobody in ranked. */
export function hostSeatOf(state: Auction2MatchState): AuctionPlayer | null {
  if (state.origin !== 'lobby') return null;
  const here = state.seats.filter((seat) => !seat.isBot && !seat.forfeited && !seat.leftReplay);
  return here.find((seat) => seat.userId === state.hostUserId) ?? here[0] ?? null;
}

/** The managers whose number a silent lot still waits for. */
export const sealedToCome = (seats: readonly AuctionPlayer[], lot: Auction2LotState): AuctionPlayer[] => (
  seats.filter((seat) => isLiveBidder(seat, lot) && !lot.sealed?.[seat.seatId])
);
