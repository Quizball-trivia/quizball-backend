import { rng } from '../../draft/draft.rules.js';
import { POSITION_GROUPS } from '../auction.constants.js';
import type { AuctionFootballer, AuctionPlayer, AuctionTactic, PositionGroup } from '../auction.types.js';
import { AUCTION2_ACADEMY_RATING, AUCTION2_DEFAULT_RATING, AUCTION2_RED, AUCTION2_TACTIC_EFFECT } from './auction2.constants.js';
import { AUCTION2_MANAGER_STYLES, isAuction2ManagerStyle, type Auction2ManagerStyle } from './auction2.managers.js';
import { AUCTION2_PLAYER_TYPES, AUCTION2_TYPE_CHANCES, isAuction2PlayerType, type Auction2Attributes, type Auction2PlayerType } from './auction2.player-types.js';
import { AUCTION2_OUT_OF_POSITION_PENALTY, arrangeLine, slotsOf, type Auction2Position } from './auction2.positions.js';

/**
 * The match engine: ninety minutes played minute by minute. A side attacks down its left, through the middle or down
 * its right, against the defenders who stand there; an attack may end in a chance; the chance falls to a player, and
 * his finishing against the goalkeeper decides whether it goes in. The score, the scorers and the numbers on the stats
 * sheet are all counted from the same chances, so they can never disagree.
 *
 * Pure and seeded: the same squads, tactics and seed always give the same match. The second half has a stream of its
 * own, so it can be played again after a half-time talk without touching what has been shown.
 *
 * Played by the matches made while AUCTION_CHANCE_ENGINE_ENABLED is on (`chanceEngine` on the match); the others keep the
 * score model in auction2.tournament.ts.
 */

/** Calibrated on 5,000 simulated ranked auctions, player types included (scripts in output/auction-engine): change nothing here without running them again. */
export const AUCTION2_ENGINE = {
  /** Chances per side per minute at level strength. */
  chances: 0.093,
  /** What one rating point is worth, in log chances or log conversion, to the side that has it. */
  duel: 0.132,
  duelFinish: 0.1,
  finishing: 0.106,
  keeping: 0.136,
  control: 0.032,
  /** How much more a forward's quality counts in an attack than a midfielder's in the same place. */
  forwardSay: 1.7,
  /** What one point of a tactic or a manager's style is worth. */
  tacticPoint: 0.085,
  /** Choosing the tactic that beats the other side's: this many times what the match-up is worth in points. */
  matchup: 1.7,
  /** How much more (fewer) men in an area count, attacking and defending. */
  menAttack: 0.66,
  menDefence: 0.55,
  menControl: 0.3,
  /** What a pace advantage is worth in rating points: always, against a high line, and to a side playing on the counter. */
  pace: { always: 0.25, highLine: 0.3, counter: 0.4 },
  /** The most a mismatch can add to a side's chances and to each chance, and take from them (log). */
  chancesCap: { up: 0.75, down: 1.4 },
  finishCap: { up: 0.4, down: 0.8 },
  /** A side that is behind goes forward and leaves space: what it gains and what it gives away, at the end of the match. */
  chasing: { gain: 0.2, give: 0.22 },
  /** Ten men, on top of the missing man himself. */
  tenMen: { attack: 0.22, defence: 0.24 },
} as const;

const E = AUCTION2_ENGINE;
type Channel = 0 | 1 | 2;
/** Left, middle, right, as the side itself looks up the pitch. Its left meets the other side's right. */
type Channels = readonly [number, number, number];

interface SlotRole {
  /** His share in attack, in defence, and in the midfield. */
  attack: number; defence: number; control: number;
  /** How often a chance in his area falls to him, and how often he makes one for somebody else. */
  shoots: number; makes: number;
  /** In the box for a corner or a cross. */
  heads: number;
}

const ROLE: Record<Auction2Position, SlotRole> = {
  GK: { attack: 0, defence: 0, control: 0, shoots: 0, makes: 0.02, heads: 0 },
  CB: { attack: 0.18, defence: 1, control: 0.3, shoots: 0.05, makes: 0.12, heads: 0.75 },
  LB: { attack: 0.45, defence: 0.85, control: 0.35, shoots: 0.1, makes: 0.45, heads: 0.15 },
  RB: { attack: 0.45, defence: 0.85, control: 0.35, shoots: 0.1, makes: 0.45, heads: 0.15 },
  CDM: { attack: 0.25, defence: 0.7, control: 1, shoots: 0.18, makes: 0.45, heads: 0.3 },
  CM: { attack: 0.5, defence: 0.45, control: 1, shoots: 0.35, makes: 0.8, heads: 0.25 },
  CAM: { attack: 0.85, defence: 0.2, control: 0.75, shoots: 0.65, makes: 1.1, heads: 0.2 },
  LM: { attack: 0.65, defence: 0.4, control: 0.6, shoots: 0.5, makes: 0.9, heads: 0.2 },
  RM: { attack: 0.65, defence: 0.4, control: 0.6, shoots: 0.5, makes: 0.9, heads: 0.2 },
  LW: { attack: 0.9, defence: 0.2, control: 0.3, shoots: 0.85, makes: 0.85, heads: 0.25 },
  RW: { attack: 0.9, defence: 0.2, control: 0.3, shoots: 0.85, makes: 0.85, heads: 0.25 },
  ST: { attack: 1, defence: 0.08, control: 0.1, shoots: 1.25, makes: 0.5, heads: 1 },
};

/** Where each slot plays, by how many of that slot the shape has, left to right. */
const MIDDLE: readonly (readonly Channels[])[] = [
  [[0.15, 0.7, 0.15]],
  [[0.35, 0.65, 0], [0, 0.65, 0.35]],
  [[0.45, 0.55, 0], [0.05, 0.9, 0.05], [0, 0.55, 0.45]],
];
const LEFT: Channels = [0.8, 0.2, 0];
const RIGHT: Channels = [0, 0.2, 0.8];
const channelsOf = (slot: Auction2Position, index: number, count: number): Channels => (
  slot === 'LB' || slot === 'LM' || slot === 'LW' ? LEFT
    : slot === 'RB' || slot === 'RM' || slot === 'RW' ? RIGHT
      : MIDDLE[Math.min(count, 3) - 1][Math.min(index, 2)]
);

/** Finishing and heading next to his rating, by the line on his card: a 90 centre-back does not finish like a 90 striker. */
const FINISHING: Record<PositionGroup, number> = { GK: -30, DEF: -8, MID: -3, FWD: 0 };
const HEADING = (footballer: Pick<AuctionFootballer, 'positionGroup' | 'position'>): number => (
  footballer.positionGroup === 'GK' ? -30
    : footballer.position === 'CB' || footballer.position === 'ST' ? 0
      : footballer.positionGroup === 'MID' ? -4 : -6
);

/** What an average side has in each area (4-3-3 and 4-4-2), so that level sides create the base number of chances. */
const LEVEL = { attack: [1.5, 2.55, 1.5], defence: [1.48, 2.58, 1.48] } as const;
/** How the chances of a level match are spread. */
const SPREAD: Channels = [0.28, 0.44, 0.28];

/**
 * What a squad is given for the shape it was bought in, in log chances. Forwards are the best-rated line of a real auction,
 * so a squad with three of them scores more than its overall says; this makes up for it (measured by fit.mts). It goes by the
 * players on his books, never by the shape on the pitch: a manager cannot buy three forwards and collect it by moving them.
 */
const BOUGHT_LEVEL: Record<string, number> = { '4-4-2': 0.055, '3-5-2': 0.08 };
const boughtLevel = (seat: AuctionPlayer): number => {
  const cards = POSITION_GROUPS.flatMap((line) => seat.team.slots[line]);
  const count = (line: PositionGroup) => cards.filter((card) => card.positionGroup === line).length;
  return BOUGHT_LEVEL[`${count('DEF')}-${count('MID')}-${count('FWD')}`] ?? 0;
};

export type Auction2ChanceKind = 'through_ball' | 'box' | 'cutback' | 'cross' | 'long_shot' | 'corner' | 'free_kick' | 'penalty';
/** How likely each kind of chance is to go in, for level players. */
const WORTH: Record<Auction2ChanceKind, number> = {
  through_ball: 0.2, box: 0.135, cutback: 0.145, cross: 0.095, long_shot: 0.036, corner: 0.075, free_kick: 0.06, penalty: 0.77,
};
const SET_PIECES: readonly (readonly [Auction2ChanceKind, number])[] = [['corner', 0.17], ['free_kick', 0.035], ['penalty', 0.011]];
const SET_PIECE_SHARE = SET_PIECES.reduce((sum, [, share]) => sum + share, 0);
const OPEN_PLAY: Record<'middle' | 'wide', readonly (readonly [Auction2ChanceKind, number])[]> = {
  middle: [['through_ball', 0.3], ['box', 0.4], ['long_shot', 0.3]],
  wide: [['cross', 0.42], ['cutback', 0.36], ['long_shot', 0.22]],
};
export const headed = (kind: Auction2ChanceKind) => kind === 'cross' || kind === 'corner';

/** How high a side stands: space behind it for fast forwards. A manager's style moves the lines as it always has, and stands somewhere too. */
const TACTIC_HEIGHT = { aggressive: 1, balanced: 0, counter: -0.6 } as const;
const STYLE_SHAPE: Record<Auction2ManagerStyle, { height: number; wide?: number; counter?: number }> = {
  tiki_taka: { height: 0.5 }, gegenpress: { height: 0.8 }, park_the_bus: { height: -1, counter: 0.5 }, catenaccio: { height: -0.7, counter: 0.5 },
  total_football: { height: 0.4 }, counter_punch: { height: -0.5, counter: 1 }, wing_play: { height: 0.2, wide: 1 }, route_one: { height: -0.2, counter: 0.5 },
  fortress: { height: -0.7 }, high_line: { height: 1 }, man_marking: { height: -0.1 }, joga_bonito: { height: 0.6 },
};

export interface Auction2EnginePlayer {
  footballerId: string | null;
  name: string;
  line: PositionGroup;
  slot: Auction2Position;
  /** His rating in this slot, the points he loses there already taken off. */
  rating: number;
  type: Auction2PlayerType;
}

interface Fielded extends Auction2EnginePlayer { at: Channels; role: SlotRole; attributes: Auction2Attributes; finish: number; head: number }

/** A side as the engine reads it: who stands where, and what that adds up to in each area. Built once a squad. */
export interface Auction2Side {
  seatId: string;
  tactic: AuctionTactic;
  style: Auction2ManagerStyle | null;
  players: Fielded[];
  /** What levels the shape, in log chances: see BOUGHT_LEVEL. */
  shape: number;
  men: { attack: number[]; defence: number[]; control: number };
  quality: { attack: number[]; defence: number[]; control: number };
  /** Pace over what the ratings say, going forward and coming back. */
  pace: { attack: number[]; defence: number[] };
  keeper: number;
}

const TOTALS_FALLBACK = AUCTION2_ACADEMY_RATING;

function totalsOf(seatId: string, tactic: AuctionTactic, style: Auction2ManagerStyle | null, players: Fielded[], shape: number): Auction2Side {
  const men = { attack: [0, 0, 0], defence: [0, 0, 0], control: 0 };
  const quality = { attack: [0, 0, 0], defence: [0, 0, 0], control: 0 };
  const pace = { attack: [0, 0, 0], defence: [0, 0, 0] };
  const say = [0, 0, 0];
  let keeper: number = TOTALS_FALLBACK, sweeping = 0;
  for (const player of players) {
    const { role, at, attributes, rating } = player;
    if (player.slot === 'GK') { keeper = rating + attributes.keeping; sweeping = attributes.pace * 0.35; continue; }
    for (let c = 0; c < 3; c++) {
      const attack = role.attack * at[c], defence = role.defence * at[c];
      const voice = attack * (player.line === 'FWD' ? E.forwardSay : 1);
      men.attack[c] += attack; men.defence[c] += defence; say[c] += voice;
      quality.attack[c] += voice * (rating + attributes.creating * 0.6);
      quality.defence[c] += defence * (rating + attributes.defending);
      pace.attack[c] += attack * attributes.pace; pace.defence[c] += defence * attributes.pace;
    }
    men.control += role.control;
    quality.control += role.control * (rating + attributes.creating * 0.4 + attributes.defending * 0.3);
  }
  for (let c = 0; c < 3; c++) {
    if (men.attack[c] > 0) { quality.attack[c] /= say[c]; pace.attack[c] /= men.attack[c]; } else quality.attack[c] = TOTALS_FALLBACK;
    if (men.defence[c] > 0) { quality.defence[c] /= men.defence[c]; pace.defence[c] /= men.defence[c]; } else quality.defence[c] = TOTALS_FALLBACK;
    pace.defence[c] += sweeping;
  }
  quality.control = men.control > 0 ? quality.control / men.control : TOTALS_FALLBACK;
  return { seatId, tactic, style, players, shape, men, quality, pace, keeper };
}

function fielded(player: Auction2EnginePlayer, card: Pick<AuctionFootballer, 'positionGroup' | 'position'>, at: Channels): Fielded {
  const attributes = AUCTION2_PLAYER_TYPES[player.type];
  return {
    ...player, at, role: ROLE[player.slot], attributes,
    finish: player.rating + attributes.finishing + FINISHING[card.positionGroup],
    head: player.rating + attributes.heading + HEADING(card),
  };
}

const typeOf = (footballer: AuctionFootballer): Auction2PlayerType => (isAuction2PlayerType(footballer.playerType) ? footballer.playerType : 'all_round');

/** The squad on the pitch. A slot left empty (only for a seat that quit) is an academy player; `academy`: all eleven play like one. */
export function engineSide(seat: AuctionPlayer, options: { academy?: boolean } = {}): Auction2Side {
  const { formation, slots } = seat.team;
  const players: Fielded[] = [];
  for (const line of POSITION_GROUPS) {
    const required = formation.required[line];
    const named = slotsOf(formation.name, line, required) ?? Array.from({ length: required }, (): Auction2Position => ({ GK: 'GK', DEF: 'CB', MID: 'CM', FWD: 'ST' } as const)[line]);
    const cards = slots[line].slice(0, required);
    // A lineup the manager set himself is taken as he set it.
    const placed = cards.length > 0 && cards.every((card) => card.placed);
    const layout = placed ? null : arrangeLine(cards, named);
    const inSlot = new Map<number, { card: AuctionFootballer; penalty: number }>();
    cards.forEach((card, at) => inSlot.set(placed ? card.placed!.slotIndex : layout?.[at].slotIndex ?? at, {
      card, penalty: placed ? card.placed!.penalty : layout?.[at].outOfPosition ? AUCTION2_OUT_OF_POSITION_PENALTY : 0,
    }));
    named.forEach((slot, slotIndex) => {
      const at = channelsOf(slot, named.slice(0, slotIndex).filter((other) => other === slot).length, named.filter((other) => other === slot).length);
      const entry = inSlot.get(slotIndex);
      players.push(entry
        ? fielded({ footballerId: entry.card.id, name: entry.card.name, line, slot, ...(options.academy
          ? { rating: AUCTION2_ACADEMY_RATING, type: 'all_round' as const }
          : { rating: (entry.card.rating ?? AUCTION2_DEFAULT_RATING) - entry.penalty, type: typeOf(entry.card) }) }, entry.card, at)
        : fielded({ footballerId: null, name: '', line, slot, rating: AUCTION2_ACADEMY_RATING, type: 'all_round' }, { positionGroup: line, position: slot }, at));
    });
  }
  const style = isAuction2ManagerStyle(seat.manager?.style) ? seat.manager!.style : null;
  return totalsOf(seat.seatId, seat.tactic ?? 'balanced', style, players, options.academy ? 0 : boughtLevel(seat));
}

/** The side that is left when the match ends: without whoever was sent off. */
export function afterReds(side: Auction2Side, reds: readonly { seatId: string; footballerId: string }[]): Auction2Side {
  const index = side.players.findIndex((player) => player.footballerId !== null && reds.some((red) => red.seatId === side.seatId && red.footballerId === player.footballerId));
  return index < 0 ? side : without(side, index);
}

/**
 * The same side without one of its players. His men are gone and nothing gets better for it: when he was the weakest there,
 * the average of those who are left would rise, so no area counts for more than it did with him.
 */
function without(side: Auction2Side, index: number): Auction2Side {
  const left = totalsOf(side.seatId, side.tactic, side.style, side.players.filter((_, at) => at !== index), side.shape);
  const most = (now: number[], before: number[]) => now.map((value, c) => Math.min(value, before[c]));
  return {
    ...left,
    quality: { attack: most(left.quality.attack, side.quality.attack), defence: most(left.quality.defence, side.quality.defence), control: Math.min(left.quality.control, side.quality.control) },
    pace: { attack: most(left.pace.attack, side.pace.attack), defence: most(left.pace.defence, side.pace.defence) },
  };
}

type OrdinaryTactic = Exclude<AuctionTactic, 'manager'>;
/** What each tactic is played for: on the counter behind their line, going forward with bodies in the box, balanced by playing through. */
const PLAYED_FOR: Record<OrdinaryTactic, ReadonlySet<Auction2ChanceKind>> = {
  counter: new Set(['through_ball', 'cutback']), aggressive: new Set(['box', 'cross', 'corner']), balanced: new Set(['through_ball', 'box', 'cutback']),
};
const BEATS: Partial<Record<AuctionTactic, AuctionTactic>> = { aggressive: 'balanced', balanced: 'counter', counter: 'aggressive' };

/** What a side's tactic or its manager's style gives it, against what the other side plays. */
function planOf(side: Auction2Side, other: Auction2Side): { attack: number; defence: number; height: number; counter: number; wide: number } {
  if (side.tactic === 'manager') {
    if (!side.style) return { attack: 0, defence: 0, height: 0, counter: 0, wide: 0 };
    const move = AUCTION2_MANAGER_STYLES[side.style], shape = STYLE_SHAPE[side.style];
    return {
      attack: move.att * 0.65 + move.mid * 0.35, defence: move.def * 0.6 + move.gk * 0.25 + move.mid * 0.15,
      height: shape.height, counter: shape.counter ?? 0, wide: shape.wide ?? 0,
    };
  }
  const { shift, shiftDefence, matchupAttack, matchupDefence } = AUCTION2_TACTIC_EFFECT;
  const lean = side.tactic === 'aggressive' ? 1 : side.tactic === 'counter' ? -1 : 0;
  const matchup = E.matchup * (BEATS[side.tactic] === other.tactic ? 1 : BEATS[other.tactic] === side.tactic ? -1 : 0);
  return {
    attack: lean * shift + matchup * matchupAttack, defence: -lean * shiftDefence + matchup * matchupDefence,
    height: TACTIC_HEIGHT[side.tactic], counter: side.tactic === 'counter' ? 1 : 0, wide: 0,
  };
}

/** Steep around level, flattening out: an elite side wins 3-0, not 9-0. */
const soft = (value: number, cap: { up: number; down: number }): number => (value >= 0 ? cap.up * Math.tanh(value / cap.up) : cap.down * Math.tanh(value / cap.down));

interface Threat {
  /** Chances a minute, and how they are spread over the areas (cumulative). */
  rate: number;
  channel: [number, number];
  /** What the duel in each area adds to how good its chances are (a factor). */
  finish: [number, number, number];
}

function threatOf(side: Auction2Side, other: Auction2Side): Threat {
  const plan = planOf(side, other), against = planOf(other, side);
  const paceUse = Math.max(0.05, E.pace.always + E.pace.highLine * against.height + E.pace.counter * plan.counter);
  const control = E.control * (side.quality.control - other.quality.control) + E.menControl * Math.log(Math.max(0.2, side.men.control) / Math.max(0.2, other.men.control));
  const tactic = E.tacticPoint * (plan.attack - against.defence);
  const weights = [0, 0, 0];
  const finish: [number, number, number] = [1, 1, 1];
  for (let c = 0; c < 3; c++) {
    const facing = 2 - c;
    const edge = side.quality.attack[c] - other.quality.defence[facing] + paceUse * (side.pace.attack[c] - other.pace.defence[facing]);
    const men = E.menAttack * Math.log(Math.max(0.15, side.men.attack[c]) / LEVEL.attack[c]) - E.menDefence * Math.log(Math.max(0.15, other.men.defence[facing]) / LEVEL.defence[facing]);
    const wide = c === 1 ? 1 - 0.25 * plan.wide : 1 + 0.2 * plan.wide;
    weights[c] = SPREAD[c] * wide * Math.exp(soft(E.duel * edge + control + tactic * 0.75 + men, E.chancesCap));
    finish[c] = Math.exp(soft(E.duelFinish * edge + tactic * 0.25, E.finishCap));
  }
  const total = weights[0] + weights[1] + weights[2];
  return { rate: E.chances * total * Math.exp(side.shape - other.shape), channel: [weights[0] / total, (weights[0] + weights[1]) / total], finish };
}

/** How likely this player is to score this kind of chance against this goalkeeper. */
function goalChance(kind: Auction2ChanceKind, player: Fielded, keeper: number, finish: number): number {
  if (kind === 'penalty') return penaltyChance(player, keeper);
  const skill = headed(kind) ? player.head : player.finish;
  const reference = headed(kind) ? -1 : -1.5;
  const factor = Math.exp(soft(E.finishing * (skill - reference) - E.keeping * keeper - (E.finishing - E.keeping) * LEVEL_RATING, E.finishCap));
  // (A shot from distance is a skill of its own, on top of what any finisher can do.)
  return Math.min(0.72, WORTH[kind] * factor * (kind === 'long_shot' ? Math.exp(player.attributes.distance * 0.06) : 1) * (kind === 'corner' || kind === 'free_kick' ? 1 : finish));
}
/** Where a rating stops cancelling out: finishing and goalkeeping are not worth the same per point. */
const LEVEL_RATING = 85;

const penaltyChance = (player: Fielded, keeper: number): number => Math.min(0.92, Math.max(0.55, WORTH.penalty + 0.006 * (player.finish - keeper + 2)));

/** The cumulative weights of who a chance of this kind in this area falls to. */
function shooters(side: Auction2Side, kind: Auction2ChanceKind, channel: Channel): { weights: number[]; total: number } {
  let total = 0;
  const weights = side.players.map((player) => {
    const { role, at } = player;
    // The better player gets the ball more often: 4% for every point above 60.
    const good = 1 + Math.max(0, player.rating - 60) * 0.04;
    const weight = kind === 'penalty' ? (player === penaltyTaker(side) ? 1 : 0)
      : kind === 'free_kick' ? (player === freeKickTaker(side) ? 1 : 0)
      : kind === 'corner' ? role.heads * Math.exp((player.head - player.rating) * 0.05) * good
        : kind === 'cross' ? role.heads * (0.35 + at[1]) * (player.line === 'DEF' ? 0.12 : 1) * Math.exp((player.head - player.rating) * 0.05) * good
          // Nobody leaves a shot from distance to a defender.
          : kind === 'long_shot' ? (player.line === 'DEF' ? 0 : role.shoots * (0.5 + role.control) * (0.15 + at[channel]) * good)
            : role.shoots * (0.15 + at[channel]) * good;
    // What kind of player he is: a poacher is found in the box, a sprinter behind the line.
    total += weight * (kind === 'penalty' || kind === 'free_kick' ? 1 : AUCTION2_TYPE_CHANCES[player.type]?.[kind] ?? 1);
    return total;
  });
  return { weights, total };
}

/** The one who stands over the dead ball: the best midfielder or forward for it. (A side always has one: at most one man goes off.) */
function takerBy(side: Auction2Side, worth: (player: Fielded) => number): Fielded | null {
  let best: Fielded | null = null;
  for (const player of side.players) if ((player.line === 'MID' || player.line === 'FWD') && (!best || worth(player) > worth(best))) best = player;
  return best;
}
const penaltyTaker = (side: Auction2Side) => takerBy(side, (player) => player.finish);
const freeKickTaker = (side: Auction2Side) => takerBy(side, (player) => player.rating + player.attributes.creating + player.attributes.finishing + player.attributes.distance * 0.5);

interface Pair {
  home: Auction2Side; away: Auction2Side;
  threats: [Threat, Threat];
  /** Share of the ball. */
  possession: number;
  /** What playing with ten, or against ten, does to each side's chances. */
  short: [number, number];
  shooterCache: Map<string, { weights: number[]; total: number }>;
  /** Goals a chance is worth on average, each side: for a score without its story. */
  worth: [number, number] | null;
}

const shortOf = (side: Auction2Side, other: Auction2Side): number => Math.exp((side.players.length < 11 ? -E.tenMen.attack : 0) + (other.players.length < 11 ? E.tenMen.defence : 0));

function pairOf(home: Auction2Side, away: Auction2Side): Pair {
  const planHome = planOf(home, away), planAway = planOf(away, home);
  const share = 0.045 * (home.quality.control - away.quality.control) + 0.5 * Math.log(Math.max(0.2, home.men.control) / Math.max(0.2, away.men.control))
    + 0.22 * (planHome.height - planAway.height);
  return { home, away, threats: [threatOf(home, away), threatOf(away, home)], possession: 1 / (1 + Math.exp(-share)), short: [shortOf(home, away), shortOf(away, home)], shooterCache: new Map(), worth: null };
}

function shootersOf(pair: Pair, index: 0 | 1, kind: Auction2ChanceKind, channel: Channel) {
  const key = `${index}${kind}${kind === 'corner' || kind === 'penalty' || kind === 'free_kick' || kind === 'cross' ? '' : channel}`;
  let found = pair.shooterCache.get(key);
  if (!found) { found = shooters(index === 0 ? pair.home : pair.away, kind, channel); pair.shooterCache.set(key, found); }
  return found;
}

/** What one chance of this side is worth, over every area, kind and shooter. */
function worthOf(pair: Pair, index: 0 | 1): number {
  const side = index === 0 ? pair.home : pair.away, keeper = (index === 0 ? pair.away : pair.home).keeper, threat = pair.threats[index];
  const shares = [threat.channel[0], threat.channel[1] - threat.channel[0], 1 - threat.channel[1]];
  const average = (kind: Auction2ChanceKind, channel: Channel) => {
    const { weights, total } = shootersOf(pair, index, kind, channel);
    let sum = 0, before = 0;
    side.players.forEach((player, at) => { if (weights[at] > before) sum += (weights[at] - before) * goalChance(kind, player, keeper, threat.finish[channel]); before = weights[at]; });
    return total > 0 ? sum / total : 0;
  };
  let worth = 0;
  for (const [kind, share] of SET_PIECES) worth += share * average(kind, 1);
  for (const channel of [0, 1, 2] as const) {
    for (const [kind, share] of OPEN_PLAY[channel === 1 ? 'middle' : 'wide']) worth += (1 - SET_PIECE_SHARE) * shares[channel] * share * average(kind, channel);
  }
  return worth;
}

/** Tired legs and open games: a little more happens as the match goes on. */
const tempo = (minute: number): number => 0.9 + 0.2 * (minute / 90);

/**
 * What the clock and the score do to a side's chances, by its lead (-2 or worse … +2 or better) and the minute: the side
 * behind goes forward and leaves space, more so late on.
 */
const MOMENT: readonly (readonly number[])[] = [-2, -1, 0, 1, 2].map((lead) => Array.from({ length: 91 }, (_, minute) => {
  const late = 0.25 + 0.75 * Math.max(0, (minute - 30) / 60);
  const push = Math.min(1, 0.65 * Math.abs(lead)) * late;
  return tempo(minute) * Math.exp(push * (lead < 0 ? E.chasing.gain : E.chasing.give));
}));
const momentOf = (lead: number, minute: number): number => MOMENT[lead < -2 ? 0 : lead > 2 ? 4 : lead + 2][minute];

export interface Auction2Chance {
  minute: number;
  /** Minutes into added time, when `minute` is 45 or 90. */
  extra?: number;
  seatId: string;
  kind: Auction2ChanceKind;
  /** Where the attack came: the attacking side's left, the middle, its right. */
  channel: 'left' | 'middle' | 'right';
  shooterId: string | null;
  shooterName: string;
  assistId: string | null;
  assistName: string;
  /** How likely it was to go in. */
  expected: number;
  /** The side's tactic has the better of the other's, and this is the kind of chance it is played for. */
  tactic?: OrdinaryTactic;
  outcome: 'goal' | 'save' | 'miss' | 'block' | 'woodwork';
}

export interface Auction2EngineRed { seatId: string; footballerId: string; name: string; minute: number; second: boolean }

export interface Auction2SimStats { possession: number; shots: number; shotsOnTarget: number; saves: number; bigChances: number; expectedGoals: number }

export interface Auction2SimMatch {
  homeGoals: number;
  awayGoals: number;
  halfTime: [number, number];
  /** The home side's share of the ball in the first half (%): it must not depend on a second half nobody has seen. */
  halfTimePossession: number;
  /** Every chance of the match in order, the goals among them. */
  chances: Auction2Chance[];
  reds: Auction2EngineRed[];
  addedTime: [number, number];
  stats: { home: Auction2SimStats; away: Auction2SimStats };
}

const FOULER: Record<PositionGroup, number> = { GK: 0, DEF: 1, MID: 0.8, FWD: 0.3 };
const CHANNEL_NAMES = ['left', 'middle', 'right'] as const;

/** Who is sent off, if anyone: one draw a side, so the squad never changes how often it happens. */
function redOf(side: Auction2Side, draw: () => number): (Auction2EngineRed & { index: number }) | null {
  const roll = draw(), who = draw(), when = draw();
  if (roll >= AUCTION2_RED.chance) return null;
  // Only a player on the books can be sent off, never an academy filler.
  const weights = side.players.map((player) => (player.footballerId === null ? 0 : FOULER[player.line] * Math.exp(player.attributes.defending * 0.05)));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (total <= 0) return null;
  let at = who * total;
  let index = weights.findIndex((weight) => weight > 0 && (at -= weight) <= 0);
  if (index < 0) index = weights.reduce((last, weight, place) => (weight > 0 ? place : last), 0);
  const player = side.players[index];
  return {
    seatId: side.seatId, footballerId: player.footballerId!, name: player.name, index,
    minute: AUCTION2_RED.fromMinute + Math.floor(when * (AUCTION2_RED.toMinute - AUCTION2_RED.fromMinute + 1)),
    second: roll < AUCTION2_RED.chance * AUCTION2_RED.secondYellowShare,
  };
}

/** Which place in a cumulative list a draw lands on. */
function landing(weights: readonly number[], total: number, draw: number): number {
  const at = draw * total;
  for (let index = 0; index < weights.length; index++) if (at < weights[index]) return index;
  return weights.length - 1;
}

function kindOf(channel: Channel, roll: number): Auction2ChanceKind {
  let at = roll;
  for (const [kind, share] of SET_PIECES) if ((at -= share) < 0) return kind;
  at /= 1 - SET_PIECE_SHARE;
  const open = OPEN_PLAY[channel === 1 ? 'middle' : 'wide'];
  for (const [kind, share] of open) if ((at -= share) < 0) return kind;
  return open[open.length - 1][0];
}

const ALONE: ReadonlySet<Auction2ChanceKind> = new Set(['penalty', 'free_kick']);

function assistFor(side: Auction2Side, shooter: Fielded, kind: Auction2ChanceKind, channel: Channel, draw: () => number): Fielded | null {
  const none = draw(), who = draw();
  if (ALONE.has(kind) || none < 0.2) return null;
  let total = 0;
  const weights = side.players.map((player) => {
    if (player === shooter) return total;
    const near = kind === 'corner' ? 1 : 0.2 + player.at[channel];
    total += player.role.makes * near * (1 + Math.max(0, player.rating - 60) * 0.04) * Math.exp(player.attributes.creating * 0.07);
    return total;
  });
  return total > 0 ? side.players[landing(weights, total, who)] : null;
}

/** The sides as they come back out after a talk at half-time: the same players, with the tactic chosen there. */
export interface Auction2HalfTime { home?: Auction2Side; away?: Auction2Side }

export interface Auction2MatchInput {
  home: Auction2Side;
  away: Auction2Side;
  seed: string;
  /** After a half-time talk: the sides from then on, and a seed no client has seen. The first half stands as it was. */
  halfTime?: Auction2HalfTime & { seed?: string };
}

/** The match, chance by chance. */
export function playEngineMatch(input: Auction2MatchInput): Auction2SimMatch {
  const { seed } = input;
  const opening = rng(`${seed}|engine|opening`);
  const reds = [redOf(input.home, opening), redOf(input.away, opening)] as const;
  const addedTime: [number, number] = [1 + Math.floor(opening() * 3), 2 + Math.floor(opening() * 5)];
  const goals: [number, number] = [0, 0];
  const chances: Auction2Chance[] = [];
  const sides: [Auction2Side, Auction2Side] = [input.home, input.away];
  const off: [boolean, boolean] = [false, false];
  let pair = pairOf(sides[0], sides[1]);
  let ball = 0, minutes = 0;
  let halfTime: [number, number] = [0, 0];

  const playMinute = (minute: number, extra: number, draw: () => number) => {
    for (const index of [0, 1] as const) {
      const red = reds[index];
      if (!red || off[index] || minute < red.minute) continue;
      off[index] = true;
      sides[index] = without(sides[index], red.index);
      pair = pairOf(sides[0], sides[1]);
    }
    ball += pair.possession; minutes++;
    const lead = goals[0] - goals[1];
    const home = rateAt(pair, 0, lead, minute), away = rateAt(pair, 1, -lead, minute);
    const roll = draw();
    if (roll >= home + away) return;
    const index: 0 | 1 = roll < home ? 0 : 1;
    const side = sides[index], other = sides[1 - index], threat = pair.threats[index];
    const where = draw();
    const channel: Channel = where < threat.channel[0] ? 0 : where < threat.channel[1] ? 1 : 2;
    const kind = kindOf(channel, draw());
    const { weights, total } = shootersOf(pair, index, kind, channel);
    const shooter = side.players[landing(weights, total, draw())];
    const maker = assistFor(side, shooter, kind, channel, draw);
    const expected = goalChance(kind, shooter, other.keeper, threat.finish[channel]);
    const finish = draw(), how = draw();
    const scored = finish < expected;
    if (scored) goals[index]++;
    chances.push({
      minute, ...(extra > 0 ? { extra } : {}), seatId: side.seatId, kind, channel: CHANNEL_NAMES[channel],
      shooterId: shooter.footballerId, shooterName: shooter.name, assistId: maker?.footballerId ?? null, assistName: maker?.name ?? '',
      expected: Math.round(expected * 1000) / 1000,
      ...(side.tactic !== 'manager' && BEATS[side.tactic] === other.tactic && PLAYED_FOR[side.tactic].has(kind) ? { tactic: side.tactic } : {}),
      outcome: scored ? 'goal' : how < 0.3 ? 'save' : how < 0.69 ? 'miss' : how < 0.97 || kind === 'penalty' ? (kind === 'penalty' ? 'save' : 'block') : 'woodwork',
    });
  };

  const first = rng(`${seed}|engine|first`);
  for (let minute = 1; minute <= 45; minute++) playMinute(minute, 0, first);
  for (let extra = 1; extra <= addedTime[0]; extra++) playMinute(45, extra, first);
  halfTime = [goals[0], goals[1]];
  const halfTimePossession = Math.round((ball / minutes) * 100);
  if (input.halfTime) {
    [input.halfTime.home, input.halfTime.away].forEach((back, index) => {
      // Whoever was sent off before the break stays off.
      if (back) sides[index] = off[index] ? without(back, reds[index]!.index) : back;
    });
    pair = pairOf(sides[0], sides[1]);
  }
  const second = rng(`${input.halfTime?.seed ?? seed}|engine|second`);
  for (let minute = 46; minute <= 90; minute++) playMinute(minute, 0, second);
  for (let extra = 1; extra <= addedTime[1]; extra++) playMinute(90, extra, second);

  const possession = Math.round((ball / minutes) * 100);
  const statsOf = (index: 0 | 1): Auction2SimStats => {
    const mine = chances.filter((chance) => chance.seatId === sides[index].seatId);
    const theirs = chances.filter((chance) => chance.seatId !== sides[index].seatId);
    return {
      possession: index === 0 ? possession : 100 - possession,
      shots: mine.length,
      shotsOnTarget: mine.filter((chance) => chance.outcome === 'goal' || chance.outcome === 'save').length,
      saves: theirs.filter((chance) => chance.outcome === 'save').length,
      bigChances: mine.filter((chance) => chance.expected >= 0.2).length,
      expectedGoals: Math.round(mine.reduce((sum, chance) => sum + chance.expected, 0) * 100) / 100,
    };
  };
  return {
    homeGoals: goals[0], awayGoals: goals[1], halfTime, halfTimePossession, chances, addedTime, stats: { home: statsOf(0), away: statsOf(1) },
    reds: reds.flatMap((red) => { if (!red) return []; const { index: _, ...card } = red; return [card]; }).sort((a, b) => a.minute - b.minute),
  };
}

/** Chances a minute, both sides, as the match stands: the clock, the score and the men on the pitch. */
function rateAt(pair: Pair, index: 0 | 1, lead: number, minute: number): number {
  return Math.min(0.45, pair.threats[index].rate * pair.short[index] * momentOf(lead, minute));
}

/** Goals a side counted exactly: past nine it no longer matters by how much. */
const GRID = 10;

function valued(home: Auction2Side, away: Auction2Side): Pair {
  const pair = pairOf(home, away);
  pair.worth = [worthOf(pair, 0), worthOf(pair, 1)];
  return pair;
}

/** How likely every score is, eleven against eleven: the minutes of the match worked through once, no luck involved. */
function scoreGrid(pair: Pair): Float64Array {
  // Two grids taken in turns. A new one every minute is native memory, and a server short of that memory marks its whole
  // heap inside this loop: 100 ms of work became stops of a second.
  let grid = new Float64Array(GRID * GRID), next = new Float64Array(GRID * GRID);
  grid[0] = 1;
  // Goals a minute for each side, by its lead.
  const forHome = [0, 0, 0, 0, 0], forAway = [0, 0, 0, 0, 0];
  // Three to nine minutes are added over the two halves: six on average.
  for (let clock = 1; clock <= 96; clock++) {
    const minute = Math.min(clock, 90);
    for (let lead = -2; lead <= 2; lead++) {
      forHome[lead + 2] = rateAt(pair, 0, lead, minute) * pair.worth![0];
      forAway[lead + 2] = rateAt(pair, 1, -lead, minute) * pair.worth![1];
    }
    next.fill(0);
    for (let h = 0; h < GRID; h++) {
      for (let a = 0; a < GRID; a++) {
        const here = grid[h * GRID + a];
        if (here === 0) continue;
        const lead = Math.max(-2, Math.min(2, h - a)) + 2;
        const up = h < GRID - 1 ? forHome[lead] : 0, across = a < GRID - 1 ? forAway[lead] : 0;
        next[h * GRID + a] += here * (1 - up - across);
        if (up > 0) next[(h + 1) * GRID + a] += here * up;
        if (across > 0) next[h * GRID + a + 1] += here * across;
      }
    }
    [grid, next] = [next, grid];
  }
  return grid;
}

/** What the bookmaker knows before kick-off: how likely each result is. He does not know who will be sent off. */
export function engineOdds(home: Auction2Side, away: Auction2Side): { home: number; draw: number; both: number } {
  const grid = scoreGrid(valued(home, away));
  const odds = { home: 0, draw: 0, both: 0 };
  grid.forEach((chance, index) => {
    const h = Math.floor(index / GRID), a = index % GRID;
    if (h > a) odds.home += chance;
    else if (h === a) odds.draw += chance;
    if (h > 0 && a > 0) odds.both += chance;
  });
  return odds;
}

const NO_REDS: readonly Auction2EngineRed[] = [];

/**
 * Two sides met many times over (the title chances): only the score, from the same rates as the match itself but without
 * asking who shot. Prepared once a pairing; only a match with a sending-off is walked through minute by minute.
 */
export function quickMatches(home: Auction2Side, away: Auction2Side): (draw: () => number) => [home: number, away: number, reds: readonly Auction2EngineRed[]] {
  const full = valued(home, away);
  let sum = 0;
  const upTo = scoreGrid(full).map((chance) => (sum += chance));
  // The two sides as they stand after sendings-off, by who is gone (-1: nobody). One match in ten asks, mostly for the same few.
  const left = new Map<string, Pair>();
  const remaining = (homeOff: number, awayOff: number): Pair => {
    const key = `${homeOff}|${awayOff}`;
    let pair = left.get(key);
    if (!pair) left.set(key, pair = valued(homeOff < 0 ? home : without(home, homeOff), awayOff < 0 ? away : without(away, awayOff)));
    return pair;
  };
  return (draw) => {
    const reds = [redOf(home, draw), redOf(away, draw)] as const;
    if (!reds[0] && !reds[1]) {
      const at = draw() * sum;
      let low = 0, high = upTo.length - 1;
      while (low < high) { const middle = (low + high) >> 1; if (upTo[middle] > at) high = middle; else low = middle + 1; }
      return [Math.floor(low / GRID), low % GRID, NO_REDS];
    }
    const goals: [number, number] = [0, 0];
    const off: [boolean, boolean] = [false, false];
    let pair = full;
    for (let clock = 1; clock <= 96; clock++) {
      const minute = Math.min(clock, 90);
      for (const index of [0, 1] as const) {
        const red = reds[index];
        if (!red || off[index] || minute < red.minute) continue;
        off[index] = true;
        pair = remaining(off[0] ? reds[0]!.index : -1, off[1] ? reds[1]!.index : -1);
      }
      const lead = goals[0] - goals[1];
      const homeGoal = rateAt(pair, 0, lead, minute) * pair.worth![0], roll = draw();
      if (roll < homeGoal) goals[0]++;
      else if (roll < homeGoal + rateAt(pair, 1, -lead, minute) * pair.worth![1]) goals[1]++;
    }
    return [goals[0], goals[1], reds.filter((red) => red !== null)];
  };
}

/** The goals each side can expect from this meeting at kick-off, level all the way: for reading a match-up. */
export function engineExpectation(home: Auction2Side, away: Auction2Side): [number, number] {
  const pair = pairOf(home, away);
  return [pair.threats[0].rate * worthOf(pair, 0) * 96, pair.threats[1].rate * worthOf(pair, 1) * 96];
}

export interface Auction2EngineKick { round: number; seatId: string; playerId: string | null; playerName: string; scored: boolean }

/** A shootout: the best finishers first, each against the other side's goalkeeper, until one side cannot be caught. */
export function engineShootout(home: Auction2Side, away: Auction2Side, seed: string): { home: number; away: number; kicks: Auction2EngineKick[] } {
  const draw = rng(`${seed}|engine|pens`);
  const sides = [home, away] as const;
  const takers = sides.map((side) => [...side.players].sort((a, b) => b.finish - a.finish || String(a.footballerId).localeCompare(String(b.footballerId))));
  const score: [number, number] = [0, 0];
  const kicks: Auction2EngineKick[] = [];
  for (let round = 1; round <= 60; round++) {
    for (const index of [0, 1] as const) {
      const taker = takers[index][(round - 1) % takers[index].length];
      const scored = draw() < penaltyChance(taker, sides[1 - index].keeper);
      if (scored) score[index]++;
      kicks.push({ round, seatId: sides[index].seatId, playerId: taker.footballerId, playerName: taker.name, scored });
      if (round <= 5) {
        const homeLeft = 5 - round, awayLeft = homeLeft + (index === 0 ? 1 : 0);
        if (score[0] - score[1] > awayLeft || score[1] - score[0] > homeLeft) return { home: score[0], away: score[1], kicks };
      }
    }
    if (round >= 5 && score[0] !== score[1]) return { home: score[0], away: score[1], kicks };
  }
  // Sixty rounds level: never seen. The side listed first, the higher in the table, goes through.
  return { home: score[0] + 1, away: score[1], kicks };
}
