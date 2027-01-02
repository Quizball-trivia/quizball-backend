import type { Emote } from '../../emotes/emotes.constants.js';
import { POSITION_GROUPS } from '../auction.constants.js';
import type { AuctionFootballer, AuctionPlayer, AuctionTactic, PositionGroup } from '../auction.types.js';
import { attackPower, defencePower } from '../../draft/draft.rules.js';
import {
  type Auction2Reaction,
  AUCTION2_BID_STEP,
  AUCTION2_DEFAULT_RATING,
  AUCTION2_FORMATIONS,
  AUCTION2_MIN_PLAYER_COST,
  AUCTION2_SQUAD_SIZE,
  AUCTION2_SILENT,
  AUCTION2_STARTING_BUDGET,
  AUCTION2_TACTICS,
  auction2TimelineOf,
  auction2TournamentDurationMs,
} from './auction2.constants.js';
import { AUCTION2_DECK_SEATS, AUCTION2_DECK_SIZE, AUCTION2_EXPECTED_RATING, AUCTION2_REPLACEMENT_RATING, deckQuota, ratingInPack } from './auction2.packs.js';
import { AUCTION2_OUT_OF_POSITION_PENALTY, arrangeLine, slotsOf } from './auction2.positions.js';
import { canRaise, emptySlotsOf, isComputerRun, isLiveBidder, isVacant, maxBidFor, minBidFor, needsManager, reserveFor } from './auction2.rules.js';
import type { Auction2DealPick, Auction2LastDeal, Auction2LotState, Auction2MatchState } from './auction2.types.js';

/**
 * How a bot seat bids on the open clock. Pure and deterministic: the same
 * state gives the same decision, so a timer that fires twice, or on another
 * replica, cannot make a bot do two different things.
 *
 * A bot plays the way a sensible manager does, in three steps:
 *
 *  1. WHAT IS HE WORTH. A player has a price that does not come from the bot's
 *     wallet: so much for every rating point above a player anyone can sign
 *     for the minimum, more at a slot that weighs more in a match, less when
 *     he has no slot of his own in the bot's shape. The bot works from an
 *     ESTIMATE of the hidden rating, like a human who only sees a name and a face.
 *  2. DO I WANT HIM. The bot knows what quality its money can still buy for the
 *     slots it has left. A player clearly below that is not worth a slot: it
 *     passes and waits for a better one. A manager who has spent big takes
 *     cheap players; one who is sitting on money gets choosy and pays a little more.
 *  3. HOW DO I BID. Every bot has a character of its own, the same in every
 *     match: what it likes (stars, a level squad, bargains), which end of the
 *     pitch it builds from, how much a player out of position bothers it, which
 *     players are its favourites, and how it handles the paddle (small raises,
 *     round steps, big jumps, a late bid, now and then a last offer or an all-in).
 *
 * Two bots therefore rarely want the same player for the same money, but none
 * of them does anything a person could not explain. What a bot may pay is
 * bounded: its character and its wallet move the price in step 1 by tens of
 * per cent, a favourite player by up to another 42%, and never more than half
 * of the money it started with goes on one player.
 *
 * The same characters choose the shape before the auction and the tactic after
 * it (see the end of this file).
 */

// ── The market: what a rating point costs ────────────────────────────────────

/**
 * A player every manager can sign for the minimum price: the level a slot is worth nothing above. This and every other
 * rating below is on the scale of a pack of full strength; in a weaker pack a player is first read on it (`ratingInPack`),
 * so the best of a country's players are its stars and its average player is worth a slot.
 */
const REPLACEMENT_RATING = AUCTION2_REPLACEMENT_RATING;
/** The price of one rating point above that, at a slot of average weight. Four budgets spread over the points a deck holds. */
const POINT_PRICE = 5_200_000;
/** The quality a bot expects, on average, from a slot it has yet to fill. */
const EXPECTED_RATING = AUCTION2_EXPECTED_RATING;
/** A bot's share of attack power plus defence power by line, as the match reads them (see draft.rules). */
const LINE_POWER: Record<PositionGroup, number> = { GK: 0.25, DEF: 0.6, MID: 0.5, FWD: 0.65 };
const TOTAL_POWER = 2;
/** How far a slot's weight in the match moves its price: 1 would be the match's own arithmetic, 0 one price for every line. */
const SLOT_WEIGHT_POWER = 0.6;
/** A manager is worth the same to every side whoever he is, so he is bought on liking alone. */
const MANAGER_PRICE = { base: 2_000_000, liking: 14_000_000 };
/** How rich or poor a bot may feel: the range its prices move in when its money is far from what its squad still needs. */
const WALLET_RANGE = { min: 0.5, max: 1.5 };
/** The most of the money it started with that a bot ever puts on one player: a rule for everyone, and the stretch for a fan. */
const MOST_ON_ONE_PLAYER = { anyone: 0.42, fan: 0.5 };

// ── Characters ───────────────────────────────────────────────────────────────

export type Auction2BotTaste = 'stars' | 'balanced' | 'bargains';
export type Auction2BotLean = 'attack' | 'even' | 'defence';
export type Auction2BotHand = 'nibbler' | 'stepper' | 'jumper' | 'sniper';

/** One bot's way of playing: fixed for that bot, so the same nickname is recognisably the same manager every match. */
export interface Auction2BotCharacter {
  /** What it spends on: one or two stars and cheap players around them, a level squad, or whatever is going cheap. */
  taste: Auction2BotTaste;
  /** Which end of the pitch it pays more for. */
  lean: Auction2BotLean;
  /** How it bids: €1M at a time, in round steps, in big jumps, or late on the clock. */
  hand: Auction2BotHand;
  /** How many rating points below what it can afford it still takes a player. */
  picky: number;
  /** Its prices against the market's: a tight manager a little under, a loose one a little over. */
  thrift: number;
  /** How strongly it reacts to having more or less money than its squad needs. */
  nerve: number;
  /** Money it likes to have left for the January window. */
  keepBack: number;
  /** How much a player with no slot of his own in its shape puts it off: 0 not at all … 1 it wants none of him. */
  tidy: number;
  /** How often it says "I'm out" rather than just going quiet. */
  folds: number;
  /** 0 quick on the paddle … 1 slow. */
  pace: number;
}

const pick = <T>(roll: number, options: readonly (readonly [T, number])[]): T => {
  let at = roll * options.reduce((sum, [, share]) => sum + share, 0);
  for (const [value, share] of options) {
    at -= share;
    if (at < 0) return value;
  }
  return options[options.length - 1][0];
};

export function botCharacter(seat: Pick<AuctionPlayer, 'displayName' | 'botProfile'>): Auction2BotCharacter {
  // A roster bot keeps its character across matches; one without a profile is told apart by its name.
  const self = String(seat.botProfile?.personalitySeed ?? seat.displayName);
  const trait = (name: string) => botUnit('character', self, name);
  const taste = pick<Auction2BotTaste>(trait('taste'), [['stars', 0.3], ['balanced', 0.4], ['bargains', 0.3]]);
  return {
    taste,
    lean: pick<Auction2BotLean>(trait('lean'), [['attack', 0.35], ['even', 0.35], ['defence', 0.3]]),
    hand: pick<Auction2BotHand>(trait('hand'), [['nibbler', 0.3], ['stepper', 0.35], ['jumper', 0.2], ['sniper', 0.15]]),
    picky: (taste === 'stars' ? 2.5 : taste === 'balanced' ? 3.5 : 4.5) + 2 * trait('picky'),
    thrift: (taste === 'bargains' ? 0.86 : 0.94) + 0.12 * trait('thrift'),
    nerve: 0.7 + 0.3 * trait('nerve'),
    keepBack: Math.round((taste === 'bargains' ? 8 : 0) + 16 * trait('keep')) * 1_000_000,
    tidy: 0.25 + 0.5 * trait('tidy'),
    folds: 0.85 + 0.14 * trait('folds'),
    pace: trait('pace'),
  };
}

const LEAN: Record<Auction2BotLean, Record<PositionGroup, number>> = {
  attack: { GK: 0.86, DEF: 0.92, MID: 1.04, FWD: 1.14 },
  even: { GK: 1, DEF: 1, MID: 1, FWD: 1 },
  defence: { GK: 1.12, DEF: 1.1, MID: 1, FWD: 0.9 },
};

/** How a taste moves the price along the rating scale: −1 at a squad player … +1 at a superstar. */
const TASTE_TILT: Record<Auction2BotTaste, number> = { stars: 0.25, balanced: 0, bargains: -0.15 };

/** The shape a bot buys for. Most play 4-3-3; a manager who builds from the back likes a second bank of four. */
const FORMATION_SHARE: Record<Auction2BotLean, readonly [number, number, number]> = {
  attack: [0.6, 0.25, 0.15],
  even: [0.5, 0.28, 0.22],
  defence: [0.33, 0.42, 0.25],
};

export function botFormation(matchId: string, seat: Pick<AuctionPlayer, 'seatId' | 'displayName' | 'botProfile'>): (typeof AUCTION2_FORMATIONS)[number] {
  const share = FORMATION_SHARE[botCharacter(seat).lean];
  return pick(botUnit(matchId, seat.seatId, 'formation'), AUCTION2_FORMATIONS.map((formation, index) => [formation, share[index] ?? 0] as const));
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
  /** The bot does not want him, or not at this price: it drops out, so the lot can close without running the clock down. */
  | { action: 'out'; delayMs: number }
  /** The last deal: which of its two cards it takes. */
  | { action: 'deal'; pick: Auction2DealPick; delayMs: number }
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

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

function skillOf(seat: AuctionPlayer): number {
  return clamp(seat.botProfile?.baseSkill ?? 0.4, 0, 1);
}

/** What the player's rating counts for in this match's pack. */
const ratingHere = (state: Pick<Auction2MatchState, 'packLevel'>, footballer: AuctionFootballer) =>
  ratingInPack(footballer.rating ?? AUCTION2_DEFAULT_RATING, state.packLevel);

/** How far off a bot can be about a player's hidden rating, in points, by its skill. */
const ESTIMATE_MISS = { weakest: 4.2, strongest: 1.5 };

/** The rating this bot believes the player has, as it counts in this pack. */
export function botEstimatedRating(matchId: string, seat: AuctionPlayer, lot: Auction2LotState, level?: Auction2MatchState['packLevel']): number {
  const rating = ratingHere({ packLevel: level }, lot.footballer);
  // ±4 points for the weakest bot, ±1.5 for the strongest, and mostly much less: two draws, so a big miss is rare.
  // (Jan 2027: ±3 and ±1 before. The owner wanted bots to win a little less often; a person only sees a name and a face too.)
  // Nobody misjudges a superstar by much: everyone knows who he is.
  const error = (ESTIMATE_MISS.weakest - (ESTIMATE_MISS.weakest - ESTIMATE_MISS.strongest) * skillOf(seat)) * (rating >= 92 ? 0.5 : 1);
  const draw = botUnit(matchId, seat.seatId, lot.footballer.id, 'estimate') + botUnit(matchId, seat.seatId, lot.footballer.id, 'estimate-2') - 1;
  return rating + draw * error;
}

/** What one slot of this line weighs in the seat's own shape, 1 being the average slot. Fewer forwards, dearer forwards. */
function slotWeight(seat: AuctionPlayer, line: PositionGroup): number {
  const slots = Math.max(1, seat.team.formation.required[line]);
  const share = (LINE_POWER[line] / slots) / (TOTAL_POWER / AUCTION2_SQUAD_SIZE);
  // The one slot the arithmetic rates above every other is the goalkeeper's, and no table pays for a keeper like that.
  return Math.min(Math.pow(share, SLOT_WEIGHT_POWER), line === 'GK' ? 1 : Infinity);
}

/** The price of a rating point at this seat's table: the market's, scaled to the money a friendly table starts with. */
function pointPrice(seat: AuctionPlayer): number {
  const spendable = (budget: number) => Math.max(AUCTION2_MIN_PLAYER_COST, budget - AUCTION2_SQUAD_SIZE * AUCTION2_MIN_PLAYER_COST);
  return POINT_PRICE * spendable(seat.startingBudget ?? AUCTION2_STARTING_BUDGET) / spendable(AUCTION2_STARTING_BUDGET);
}

/** The slots the seat has yet to fill, by line. */
function openSlots(seat: AuctionPlayer): Record<PositionGroup, number> {
  return Object.fromEntries(POSITION_GROUPS.map((line) => [
    line, Math.max(0, seat.team.formation.required[line] - seat.team.slots[line].length),
  ])) as Record<PositionGroup, number>;
}

/** Would he stand in a slot he plays, next to the players already signed for the line? A third centre-back in a back four would not. */
function fitsSquad(seat: AuctionPlayer, footballer: AuctionFootballer, line: PositionGroup): boolean {
  const slots = slotsOf(seat.team.formation.name, line, seat.team.formation.required[line]);
  const have = seat.team.slots[line];
  if (!slots || have.length >= slots.length) return true;
  const atHome = (players: readonly AuctionFootballer[]) => (arrangeLine(players, slots) ?? []).filter((placement) => !placement.outOfPosition).length;
  return atHome([...have, footballer]) > atHome(have);
}

/** What is still to come in a line, from what every manager can count: the shape of a deck and the lots already seen. */
function lineOutlook(state: Auction2MatchState, lot: Auction2LotState, line: PositionGroup): { unseen: number; stars: number; good: number } {
  const size = Math.ceil(AUCTION2_DECK_SIZE[line] * state.seats.length / AUCTION2_DECK_SEATS);
  const quota = deckQuota(size);
  const seen = [...state.completedLots, lot].filter((entry) => entry.positionGroup === line);
  const count = (from: number, below: number) => seen.filter((entry) => {
    const rating = ratingHere(state, entry.footballer);
    return rating >= from && rating < below;
  }).length;
  return {
    unseen: Math.max(0, size - seen.length),
    stars: Math.max(0, quota.superstar + quota.star - count(89, 200)),
    good: Math.max(0, quota.good - count(84, 89)),
  };
}

/**
 * A manager's favourite players: the same ones in every match, because they belong to the bot and not to the
 * table. Returns how far over the price it will go for this one (0: not a favourite). The bigger the name, the
 * likelier somebody at the table is a fan: about one manager in seven for a superstar, one in thirty for the rest.
 */
export function botFavourite(seat: AuctionPlayer, footballerId: string, rating: number): number {
  const self = String(seat.botProfile?.personalitySeed ?? seat.displayName);
  const chance = rating >= 93 ? 0.14 : rating >= 89 ? 0.07 : 0.03;
  if (botUnit('favourite', self, footballerId) >= chance) return 0;
  return 0.22 + 0.2 * botUnit('favourite-how-much', self, footballerId);
}

export interface Auction2BotView {
  /** The rating the bot believes the player has (a manager lot: how much it likes him, on the same scale). */
  estimate: number;
  /** The rating its money can still buy, on average, for every slot it has left. */
  affordable: number;
  /** He is one of this manager's favourite players: it pays over the odds for him. */
  fan: boolean;
  /** He has a slot of his own in this squad (always true for a manager, and for a card with no position on file). */
  fits: boolean;
  /** Does it want him at all? False: a slot is worth more to it than this player. */
  wanted: boolean;
  /** The most it will pay, in whole bid steps; 0 when it does not want him. */
  limit: number;
}

/** How the bot sees the lot: what it thinks of the player and the most it would pay. */
export function botView(state: Auction2MatchState, seat: AuctionPlayer, lot: Auction2LotState): Auction2BotView {
  const nothing = { estimate: 0, affordable: 0, fan: false, fits: true, wanted: false, limit: 0 };
  const emptySlots = emptySlotsOf(seat);
  if (emptySlots <= 0) return nothing;
  const character = botCharacter(seat);
  const open = openSlots(seat);
  const spare = Math.max(0, seat.budget - reserveFor(emptySlots));
  // What the rest of the squad would cost at the quality a manager expects: the yardstick for "rich" and "poor".
  const weightLeft = POSITION_GROUPS.reduce((sum, line) => sum + open[line] * slotWeight(seat, line) * LEAN[character.lean][line], 0);
  const managerLeft = needsManager(seat) ? MANAGER_PRICE.base + MANAGER_PRICE.liking / 2 : 0;
  const price = pointPrice(seat);
  const expected = weightLeft * price * (EXPECTED_RATING - REPLACEMENT_RATING) + managerLeft;
  const wallet = clamp(Math.pow(Math.max(0, spare - character.keepBack) / Math.max(expected, 1), character.nerve), WALLET_RANGE.min, WALLET_RANGE.max);
  // The same for this lot and this bot whatever the bidding does: a manager's mind about a player does not change with every raise.
  const mood = 0.93 + 0.14 * botUnit(state.matchId, seat.seatId, lot.lotId, 'mood');
  const cap = (wanted: number, fan = false) => {
    // Never the whole wallet on one player while most of the squad is still to buy; a fan goes further.
    const share = emptySlots >= 5 ? (fan ? 0.55 : 0.4) : emptySlots >= 3 ? (fan ? 0.7 : 0.55) : 1;
    const most = (seat.startingBudget ?? AUCTION2_STARTING_BUDGET) * (fan ? MOST_ON_ONE_PLAYER.fan : MOST_ON_ONE_PLAYER.anyone);
    const capped = Math.min(wanted, most, maxBidFor(seat), Math.max(AUCTION2_MIN_PLAYER_COST, seat.budget * share));
    return Math.floor(capped / AUCTION2_BID_STEP) * AUCTION2_BID_STEP;
  };

  if (lot.positionGroup === 'MGR') {
    // Every manager's style is worth the same in a match, so nobody should pay much for one: a little for a
    // name the table likes, a little more for one this bot likes, and what is left in the wallet has nowhere else to go.
    const liking = 0.5 * botUnit(state.matchId, lot.footballer.id, 'appeal') + 0.5 * botUnit('manager', String(seat.botProfile?.personalitySeed ?? seat.displayName), lot.footballer.id);
    const wanted = AUCTION2_MIN_PLAYER_COST + (MANAGER_PRICE.base + MANAGER_PRICE.liking * liking) * Math.min(wallet, 1.6) * character.thrift * mood;
    return { estimate: 76 + 16 * liking, affordable: 0, fan: false, fits: true, wanted: true, limit: cap(wanted) };
  }

  const line = lot.positionGroup;
  const estimate = botEstimatedRating(state.matchId, seat, lot, state.packLevel);
  const outlook = lineOutlook(state, lot, line);
  // The quality its money buys per slot from here on, and no dreaming of stars the line no longer holds.
  const reach = REPLACEMENT_RATING + Math.max(0, spare - character.keepBack) / Math.max(1, weightLeft * price);
  const ceiling = outlook.unseen <= 0 ? 84 : outlook.stars > 0 ? 91 : outlook.good > 0 ? 87 : 84;
  const affordable = clamp(reach, REPLACEMENT_RATING - 2, ceiling);
  // A player with no slot of his own in this squad plays a point worse, and a tidy manager likes him less than that.
  const fits = fitsSquad(seat, lot.footballer, line);
  const rated = estimate - (fits ? 0 : AUCTION2_OUT_OF_POSITION_PENALTY);
  // Behind the table in this line (the others have theirs nearly done): it has to start winning some.
  const rivalNeeds = state.seats
    .filter((other) => other.seatId !== seat.seatId && !isVacant(other))
    .map((other) => Math.max(0, other.team.formation.required[line] - other.team.slots[line].length))
    .filter((need) => need > 0);
  const behind = rivalNeeds.length > 0 ? Math.max(0, open[line] - rivalNeeds.reduce((sum, need) => sum + need, 0) / rivalNeeds.length) : 0;
  // A table that keeps passing gets less choosy with every player it lets go.
  const picky = character.picky + 1.5 * (state.consecutiveUnsold ?? 0) + behind;
  const short = affordable - rated + (fits ? 0 : 6 * character.tidy);
  const fan = botFavourite(seat, lot.footballer.id, ratingHere(state, lot.footballer));
  if (short > picky && fan === 0) return { estimate, affordable, fan: false, fits, wanted: false, limit: 0 };

  const points = Math.max(0, rated - REPLACEMENT_RATING);
  const tilt = 1 + TASTE_TILT[character.taste] * clamp((estimate - 87) / 6, -1, 1);
  // A player a little short of what it is after: it takes him only if he comes cheap.
  const keen = short > 0 && fan === 0 ? 1 - 0.35 * Math.min(1, short / Math.max(picky, 0.1)) : 1;
  const misfit = fits || fan > 0 ? 1 : 1 - 0.6 * character.tidy;
  const urgency = 1 + Math.min(0.2, 0.07 * behind);
  // The last star of a line it still has to fill: no second chance.
  const lastChance = estimate >= 89 && outlook.stars === 0 && open[line] > 0 ? 1.08 : 1;
  const worth = points * price * slotWeight(seat, line) * LEAN[character.lean][line];
  // His favourite player: the one lot a manager knowingly pays over the odds for.
  const wanted = AUCTION2_MIN_PLAYER_COST + worth * tilt * keen * misfit * urgency * lastChance * wallet * character.thrift * mood * (1 + fan);
  return { estimate, affordable, fan: fan > 0, fits, wanted: true, limit: cap(wanted, fan > 0) };
}

/** The most this bot will pay for the lot, in whole bid steps; 0 when it does not want him. */
export function botLimit(state: Auction2MatchState, seat: AuctionPlayer, lot: Auction2LotState): number {
  return botView(state, seat, lot).limit;
}

export interface Auction2BotTiming {
  /** Shortest and longest "thinking" pause before a bid. */
  minDelayMs: number;
  maxDelayMs: number;
}

export const AUCTION2_BOT_TIMING: Auction2BotTiming = { minDelayMs: 900, maxDelayMs: 3_600 };

const ROUND = 5 * AUCTION2_BID_STEP;
const toStep = (amount: number) => Math.round(amount / AUCTION2_BID_STEP) * AUCTION2_BID_STEP;
/** People bid in round numbers: the nearest €5M. */
const toRound = (amount: number) => Math.round(amount / ROUND) * ROUND;

/**
 * The last deal: the player it sees, when he is worth his price to it and better than what it expects of a mystery
 * player; otherwise the mystery player and the money for the lines still to come.
 */
function dealChoice(state: Auction2MatchState, seat: AuctionPlayer, lot: Auction2LotState, deal: Auction2LastDeal, timing: Auction2BotTiming): Auction2BotDecision {
  const roll = (salt: string) => botUnit(state.matchId, seat.seatId, lot.lotId, 'deal', salt);
  const character = botCharacter(seat);
  const real = timing.maxDelayMs >= 1_000;
  const delayMs = real ? 2_800 + Math.round(4_200 * clamp(roll('delay') * (0.7 + 0.6 * character.pace), 0, 1)) : timing.minDelayMs;
  const line = lot.positionGroup as PositionGroup;
  const rating = ratingHere(state, lot.footballer);
  const seen = botEstimatedRating(state.matchId, seat, lot, state.packLevel) - (fitsSquad(seat, lot.footballer, line) ? 0 : AUCTION2_OUT_OF_POSITION_PENALTY);
  // What it expects behind the mystery card: a plain player, a little better or worse as the mood takes it.
  const better = seen - (REPLACEMENT_RATING + 2 * (roll('hope') - 0.5));
  // What a rating point is worth to it now. There is no next lot to wait for in this line, so the only other use of
  // the money is the players still to buy: with more than they should cost it pays over the odds, with less it saves.
  const open = openSlots(seat);
  const later = POSITION_GROUPS.reduce((sum, other) => sum + (open[other] - (other === line ? 1 : 0)) * slotWeight(seat, other), 0);
  const needed = later * pointPrice(seat) * (EXPECTED_RATING - REPLACEMENT_RATING);
  const spare = Math.max(0, seat.budget - reserveFor(emptySlotsOf(seat)));
  const extra = deal.named.price - deal.mystery.price;
  const share = clamp(spare / Math.max(needed + extra, AUCTION2_BID_STEP), 0.4, 4);
  const worth = better * pointPrice(seat) * slotWeight(seat, line) * share * (0.85 + 0.3 * roll('dear'));
  const last = later <= 0;
  const named = better > 0 && (last || extra <= worth * (1 + botFavourite(seat, lot.footballer.id, rating)));
  return { action: 'deal', pick: named ? 'named' : 'mystery', delayMs };
}

/**
 * The silent auction: one number, without seeing the others'. A manager writes a little under the most he would pay
 * (a careful one well under it), a fan all of it; an odd million or two on top, so as not to lose to a round number.
 */
function silentNumber(state: Auction2MatchState, seat: AuctionPlayer, lot: Auction2LotState, timing: Auction2BotTiming): Auction2BotDecision {
  if (lot.sealed?.[seat.seatId]) return { action: 'wait' };
  const roll = (salt: string) => botUnit(state.matchId, seat.seatId, lot.lotId, 'silent', salt);
  const character = botCharacter(seat);
  // Counted from the lot's opening: after the announcement, and as long as a person takes to think and type.
  const real = timing.maxDelayMs >= 1_000;
  const delayMs = real ? AUCTION2_SILENT.introMs + 2_200 + Math.round(8_500 * clamp(roll('delay') * (0.7 + 0.6 * character.pace), 0, 1)) : timing.minDelayMs;
  const view = botView(state, seat, lot);
  if (!view.wanted || view.limit < AUCTION2_MIN_PLAYER_COST) return { action: 'out', delayMs };
  const share = view.fan ? 0.92 + 0.08 * roll('share') : { nibbler: 0.66, sniper: 0.74, stepper: 0.76, jumper: 0.84 }[character.hand] + 0.16 * roll('share');
  const round = toRound(view.limit * share);
  const amount = round + (roll('odd') < 0.65 ? 1 + Math.floor(2 * roll('odd-by')) : 0) * AUCTION2_BID_STEP;
  return { action: 'bid', amount: clamp(amount, AUCTION2_MIN_PLAYER_COST, view.limit), delayMs };
}

export function decideAuction2Bot(
  state: Auction2MatchState,
  seatId: string,
  timing: Auction2BotTiming = AUCTION2_BOT_TIMING
): Auction2BotDecision {
  const lot = state.currentLot;
  if (state.phase !== 'bidding' || !lot || lot.resolution !== null) return { action: 'wait' };
  const seat = state.seats.find((entry) => entry.seatId === seatId);
  if (!seat || !isComputerRun(seat) || !isLiveBidder(seat, lot)) return { action: 'wait' };
  if (lot.highestBidderSeatId === seatId) return { action: 'wait' };
  if (lot.deal) return dealChoice(state, seat, lot, lot.deal, timing);
  if (lot.silentFrom) return silentNumber(state, seat, lot, timing);

  const character = botCharacter(seat);
  const turn = lot.bids.length;
  const mood = (salt: string) => botUnit(state.matchId, seatId, lot.lotId, turn, salt);
  /** A pause of `from`…`to` of the usual thinking time, stretched for a slow manager. `to` above 1 is a bid late on the clock. */
  const pause = (from: number, to: number, salt: string) => {
    const span = timing.maxDelayMs - timing.minDelayMs;
    const share = from + (to - from) * mood(salt);
    return Math.round(timing.minDelayMs + span * clamp(share * (0.75 + 0.5 * character.pace), 0, 1.6));
  };
  const leave = (): Auction2BotDecision => (
    // Most managers say so; some just put the paddle down and let the clock run.
    botUnit(state.matchId, seatId, lot.lotId, 'fold') < character.folds
      ? { action: 'out', delayMs: pause(0, 0.55, 'out') }
      : { action: 'wait' }
  );

  const floor = minBidFor(lot);
  const view = botView(state, seat, lot);
  const leader = lot.highestBidderSeatId;
  if (!view.wanted || view.limit < floor || !canRaise(seat, lot)) {
    if (leader) return leave();
    // Nobody has bid and it does not want him. Passing costs every manager who needs the position the minimum
    // price; a bot that cannot spare it would be handed the player anyway, so it stays quiet instead.
    const spare = seat.budget - reserveFor(emptySlotsOf(seat));
    return spare >= AUCTION2_MIN_PLAYER_COST ? leave() : { action: 'wait' };
  }

  const limit = view.limit;
  // The most anyone else still in the lot could bid: a bid that high wins outright, so nothing above it makes sense.
  const rivals = state.seats.filter((other) => other.seatId !== seatId && isLiveBidder(other, lot));
  const rivalMax = Math.max(0, ...rivals.map(maxBidFor));
  const room = limit - floor;
  const big = view.estimate >= 89;
  let amount: number;
  let delayMs: number;
  /** A share of what it would still go to: the further the price is from its limit, the bigger the step it takes. */
  const stride = (from: number, to: number, salt: string) => (limit - lot.highestBid) * (from + (to - from) * mood(salt));

  if (!leader) {
    // Nobody has bid yet.
    const lukewarm = view.estimate < view.affordable && !view.fan;
    if (character.hand === 'sniper' || (lukewarm && mood('hesitate') < 0.6)) {
      // Lets the table speak first, and comes in for the minimum only if nobody does.
      amount = floor;
      delayMs = pause(0.9, 1.3, 'late');
    } else if (character.hand === 'nibbler' || room <= ROUND) {
      amount = floor + (mood('open') < 0.35 ? AUCTION2_BID_STEP : 0);
      delayMs = pause(0.1, 0.9, 'delay');
    } else if (character.hand === 'jumper' && big) {
      // A statement bid on a star: half to two thirds of what he would go to.
      amount = toRound(limit * (0.5 + 0.18 * mood('opening')));
      delayMs = pause(0.2, 1, 'delay');
    } else {
      amount = toRound(limit * (0.28 + 0.25 * mood('opening')));
      delayMs = pause(0.1, 0.9, 'delay');
    }
  } else {
    // Somebody leads, at a price it would still beat.
    const next = Math.ceil((lot.highestBid + AUCTION2_BID_STEP) / ROUND) * ROUND;
    if (room <= 2 * AUCTION2_BID_STEP) {
      amount = floor;
      delayMs = pause(0.2, 0.8, 'delay');
    } else if (character.hand === 'nibbler') {
      // €1M or €2M at a time while he is cheap; once the price is serious the steps grow, or it would take all night.
      amount = lot.highestBid < 12 * AUCTION2_BID_STEP
        ? floor + (mood('raise') < 0.3 ? AUCTION2_BID_STEP : 0)
        : lot.highestBid + Math.max(AUCTION2_BID_STEP, toStep(stride(0.15, 0.3, 'raise')));
      delayMs = pause(0, 0.6, 'delay');
    } else if (character.hand === 'sniper') {
      // Says nothing until the clock is nearly out, then just enough.
      amount = lot.highestBid + Math.max(AUCTION2_BID_STEP, toStep(stride(0.2, 0.35, 'raise')));
      delayMs = pause(0.9, 1.3, 'late');
    } else if (character.hand === 'jumper' && room > 2 * ROUND && mood('jump') < 0.5) {
      amount = toRound(lot.highestBid + stride(0.45, 0.7, 'raise'));
      delayMs = pause(0.3, 1, 'delay');
    } else {
      // Round numbers: the next one, or a few of them at once while the price is far from what it will pay.
      const reach = Math.max(next, toRound(lot.highestBid + stride(0.28, 0.48, 'raise')));
      amount = reach <= limit ? reach : next <= limit ? next : floor;
      delayMs = pause(0.1, 0.8, 'delay');
    }
    // A fight that has gone on, and the price is near what it will pay: some managers end it with their last
    // offer at once. When that is all the money they may bid, it is an all-in.
    const patience = character.hand === 'jumper' ? 4 : 6;
    if (turn >= patience && room > 2 * AUCTION2_BID_STEP && room <= 12 * AUCTION2_BID_STEP && mood('final') < (view.fan ? 0.5 : 0.25)) {
      amount = limit;
      delayMs = pause(0.4, 1.1, 'think');
    }
    // Its limit is all the money it may bid: some managers do not creep up to that, they push it all in.
    if (limit >= maxBidFor(seat) && turn >= 2 && room > 2 * AUCTION2_BID_STEP && mood('all-in') < 0.4) {
      amount = limit;
      delayMs = pause(0.4, 1.1, 'think');
    }
    // Close to its limit a manager slows down.
    if (room <= ROUND) delayMs = Math.max(delayMs, pause(0.5, 1.1, 'think'));
  }

  amount = clamp(toStep(amount), floor, limit);
  if (rivalMax >= floor) amount = Math.min(amount, rivalMax);
  return { action: 'bid', amount, delayMs };
}

// ── After the auction: tactics ───────────────────────────────────────────────

type OrdinaryTactic = (typeof AUCTION2_TACTICS)[number];
/** What beats what: aggressive over balanced, balanced over counter, counter over aggressive. */
const ANSWER_TO: Record<OrdinaryTactic, OrdinaryTactic> = { balanced: 'aggressive', counter: 'balanced', aggressive: 'counter' };

/** How often a bot with a manager opens with his style. That style beats nothing and loses to nothing: too often, and no match has a tactical edge. */
const OWN_STYLE_SHARE = 0.5;

/**
 * The tactic a bot sends its squad out with. A manager it paid for plays his way half the time; otherwise the squad
 * decides: one that is better going forward attacks, one built from the back sits and counters, and a manager's
 * own leaning tips a close call.
 */
export function botOpeningTactic(matchId: string, seat: AuctionPlayer): AuctionTactic {
  const roll = (salt: string) => botUnit(matchId, seat.seatId, 'tactic', salt);
  if (seat.manager && roll('style') < OWN_STYLE_SHARE) return 'manager';
  const line = (position: PositionGroup) => {
    const ratings = seat.team.slots[position].map((footballer) => footballer.rating ?? AUCTION2_DEFAULT_RATING);
    return ratings.length > 0 ? ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length : AUCTION2_DEFAULT_RATING;
  };
  const lines = { gk: line('GK'), def: line('DEF'), mid: line('MID'), att: line('FWD') };
  const lean = botCharacter(seat).lean;
  const edge = attackPower(lines) - defencePower(lines) + (lean === 'attack' ? 0.8 : lean === 'defence' ? -0.8 : 0);
  return pick<OrdinaryTactic>(roll('shape'), edge > 1
    ? [['aggressive', 0.6], ['balanced', 0.28], ['counter', 0.12]]
    : edge < -1
      ? [['counter', 0.6], ['balanced', 0.28], ['aggressive', 0.12]]
      : [['balanced', 0.5], ['aggressive', 0.25], ['counter', 0.25]]);
}

/**
 * The team talk before a match. A bot looks at what its next opponent played last and, often after a defeat and
 * now and then otherwise, sends out what beats it. A manager's own style is the sure thing: a bot leaves it only
 * after losing, and only sometimes. `seed` must be one no client has seen (see reviseTournament).
 */
export function botTalkTactic(seed: string, seat: AuctionPlayer, lost: boolean, opponent: AuctionPlayer | null): AuctionTactic {
  const current = seat.tactic ?? 'balanced';
  const roll = (salt: string) => botUnit(seed, seat.seatId, 'talk', salt);
  const theirs = opponent ? opponent.tactic ?? 'balanced' : null;
  const answer = theirs && theirs !== 'manager' ? ANSWER_TO[theirs] : null;
  if (current === 'manager') return lost && answer && roll('leave-style') < 0.25 ? answer : 'manager';
  if (answer && answer !== current && roll('read') < (lost ? 0.65 : 0.3)) return answer;
  if (lost) {
    if (seat.manager && roll('back-to-style') < 0.5) return 'manager';
    if (roll('shake') < 0.5) {
      const others = AUCTION2_TACTICS.filter((tactic) => tactic !== current);
      return others[Math.floor(roll('other') * others.length)];
    }
  }
  return current;
}

// ── In the room: reactions ───────────────────────────────────────────────────

/** `or`: what else would fit, for when another of them has just said it. */
interface BotWord { kind: Auction2Reaction; or?: readonly Emote[]; delayMs: number }
function oneOf(kinds: readonly Emote[], roll: number): { kind: Emote; or: readonly Emote[] } {
  const kind = kinds[Math.min(kinds.length - 1, Math.floor(roll * kinds.length))];
  return { kind, or: kinds.filter((other) => other !== kind) };
}

/**
 * What a bot seat sends to the room when the hammer falls, if anything. Most lots pass without a word: a manager
 * reacts to what a person would (a star changing hands, a price that makes the room laugh, a bargain nobody saw, a
 * silent auction gone wrong; with emotes of its own, a player it has just won), and is less likely to while the room has only just seen a reaction (`quietFor` lots
 * without one). `emotes`: the Toxic Cards this seat has (bot-emotes.ts); without them, only what everybody has.
 * `big`: worth a second reaction.
 */
export function botReaction(state: Auction2MatchState, seat: AuctionPlayer, quietFor = 99, emotes: readonly Emote[] = []): BotWord & { big: boolean } | null {
  const lot = state.currentLot;
  if (!seat.isBot || seat.forfeited || !lot || lot.resolution !== 'sold' || lot.positionGroup === 'MGR') return null;
  const rating = ratingHere(state, lot.footballer);
  const price = lot.winningBid;
  const expected = AUCTION2_MIN_PLAYER_COST + Math.max(0, rating - REPLACEMENT_RATING) * POINT_PRICE;
  const self = String(seat.botProfile?.personalitySeed ?? seat.displayName);
  const roll = (salt: string) => botUnit(state.matchId, seat.seatId, lot.lotId, salt);
  const won = lot.winnerSeatId === seat.seatId;
  // The silent auction: how far the winner's number stood above the next one.
  const second = lot.silentFrom ? lot.bids[lot.bids.length - 2]?.amount ?? 0 : null;
  const [kind, chance, big]: [Auction2Reaction | null, number, boolean] = second !== null
    ? (won ? [null, 0, false] : price - second >= 15 * AUCTION2_BID_STEP ? ['laugh', 0.6, true] : price - second <= 2 * AUCTION2_BID_STEP ? ['shock', 0.5, true] : ['applause', 0.25, false])
    : won ? [null, 0, false]
      : price >= expected * 1.8 && price - expected >= 14 * AUCTION2_BID_STEP ? [roll('which') < 0.65 ? 'laugh' : 'shock', 0.5, true]
        : price <= expected * 0.4 && expected - price >= 14 * AUCTION2_BID_STEP ? ['shock', 0.35, false]
          : rating >= 93 ? ['applause', 0.3, false]
            : [null, 0, false];
  const calm = big ? 1 : quietFor < 2 ? 0 : quietFor < 4 ? 0.6 : 1;
  if (won && state.rated) {
    const boast = (['too_broke', 'fake_tears', 'violin', 'yawn', 'basketball'] as const).filter((word) => emotes.includes(word));
    if (boast.length === 0 || roll('react') >= 0.6 * calm) return null;
    // (After its own celebration, or the numbers of a silent auction.)
    return { ...oneOf(boast, roll('toxic-which')), big: false, delayMs: (second === null ? 900 : 3_600) + Math.round(500 * roll('react-delay')) };
  }
  if (!kind) return null;
  // Some managers hardly ever react; a few do when they can.
  const chatty = 0.3 + 0.7 * botUnit('character', self, 'chatty');
  if (roll('react') >= chance * chatty * calm) return null;
  // Too dear, or a bargain: the only two of these with words that fit (the free one, and the bought ones).
  const dear = kind === 'laugh' || (kind === 'shock' && second === null && price > expected);
  const cheap = kind === 'shock' && second === null && price < expected;
  const words = !state.rated ? null : dear ? [['overpaid'], ['robbed', 'clown', 'violin', 'finished']] as const : cheap ? [['steal'], ['nobody_wanted', 'yawn', 'finished']] as const : null;
  const own = words?.[1].filter((word) => emotes.includes(word)) ?? [];
  // Whoever has bought emotes uses them; now and then anybody calls the free word instead of pulling a face.
  const said = own.length > 0 && roll('toxic') < 0.8 ? oneOf(own, roll('toxic-which'))
    : { kind: words && roll('word') < 0.35 ? words[0][0] : kind };
  // The numbers of a silent auction are turned over first.
  return { ...said, big, delayMs: (second === null ? 500 : 3_600) + Math.round(1_300 * roll('react-delay')) };
}

/** Somebody at the table has sent a toxic emote: at most one computer seat with emotes of its own answers him, now and then. */
export function botAnswer(state: Auction2MatchState, fromSeatId: string, emotesOf: (seat: AuctionPlayer) => readonly Emote[], random: () => number = Math.random): BotWord & { seat: AuctionPlayer } | null {
  const able = state.seats.filter((seat) => seat.isBot && !seat.forfeited && seat.seatId !== fromSeatId && emotesOf(seat).length > 0);
  if (able.length === 0 || random() >= 0.4) return null;
  const seat = able[Math.floor(random() * able.length)];
  const kinds = (['clown', 'yawn', 'violin', 'fake_tears', 'popcorn', 'who_let_you', 'basketball'] as const).filter((kind) => emotesOf(seat).includes(kind));
  if (kinds.length === 0) return null;
  return { seat, ...oneOf(kinds, random()), delayMs: 1_000 + Math.round(1_800 * random()) };
}

/**
 * What a computer seat with emotes of its own says in the league: after a matchday whoever won (first of all against a
 * person), and as the final is on (`matchday` null) one of the finalists. Null: nobody has anything to say.
 */
export function botLeagueEmote(state: Auction2MatchState, matchday: number | null, emotesOf: (seat: AuctionPlayer) => readonly Emote[], random: () => number = Math.random): BotWord & { seat: AuctionPlayer } | null {
  const league = state.tournament;
  if (!league || random() >= 0.85) return null;
  const seatOf = (seatId: string | undefined) => state.seats.find((seat) => seat.seatId === seatId);
  const pairs = matchday === null
    ? [[league.final.homeSeatId, league.final.awaySeatId], [league.final.awaySeatId, league.final.homeSeatId]]
    : league.league.filter((f) => f.matchday === matchday && f.homeGoals !== f.awayGoals)
      .map((f) => (f.homeGoals > f.awayGoals ? [f.homeSeatId, f.awaySeatId] : [f.awaySeatId, f.homeSeatId]));
  const able = pairs.flatMap(([by, to]) => {
    const seat = seatOf(by);
    return seat?.isBot && !seat.forfeited && emotesOf(seat).length > 0 ? [{ seat, toPerson: seatOf(to)?.isBot === false }] : [];
  });
  const first = able.filter((one) => one.toPerson);
  const from = first.length > 0 ? first : able;
  if (from.length === 0) return null;
  const { seat } = from[Math.floor(random() * from.length)];
  const fits: readonly Emote[] = matchday === null ? ['wake_keeper', 'my_bench', 'popcorn', 'yawn'] : ['no_defence', 'pub_team', 'last_place', 'clown', 'violin', 'fake_tears', 'yawn'];
  const kinds = fits.filter((kind) => emotesOf(seat).includes(kind));
  return kinds.length === 0 ? null : { seat, ...oneOf(kinds, random()), delayMs: Math.round(1_200 * random()) };
}

/** When the final starts, after the league began. */
export const finalStartsMs = (state: Auction2MatchState, semisOnPenalties: boolean): number => {
  const matchdays = new Set(state.tournament?.league.map((fixture) => fixture.matchday) ?? []).size;
  const timeline = auction2TimelineOf(state);
  return auction2TournamentDurationMs(matchdays, false, state.transferWindow?.matchday ?? null, Boolean(state.tournament?.semis?.length), semisOnPenalties, timeline) - timeline.finalMs - (timeline.halfTimeMs ?? 0) - timeline.awardsMs;
};
/** Whether everybody has seen this matchday's results (null: the final is on). A match after a talk still to close (`nextTalk`: nextChangeMatchday) is only a forecast. */
export function leagueSeen(state: Auction2MatchState, matchday: number | null, nextTalk: number | null, nowMs = Date.now()): boolean {
  if (matchday !== null) return nextTalk === null || nextTalk >= matchday;
  const finalAt = Date.parse(state.tournamentStartedAt ?? state.updatedAt) + finalStartsMs(state, Boolean(state.tournament?.semis?.some((tie) => tie.penalties)));
  return nextTalk === null && nowMs >= finalAt;
}
