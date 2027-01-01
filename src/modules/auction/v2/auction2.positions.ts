import type { AuctionFootballer, AuctionFormation, AuctionTeam, FormationName, PositionGroup } from '../auction.types.js';

/**
 * Exact positions for Auction 2.0. A card carries the position the footballer
 * is known for and, for some, others he also plays. A formation gives each
 * line named slots; a line is always laid out so that as many of its players
 * as possible stand in a slot they play, and a player left in a slot he does
 * not play loses a rating point there.
 */

export const AUCTION2_POSITIONS = ['GK', 'CB', 'LB', 'RB', 'CDM', 'CM', 'CAM', 'LM', 'RM', 'LW', 'RW', 'ST'] as const;
export type Auction2Position = (typeof AUCTION2_POSITIONS)[number];

/** What a player gives up, in rating points, in a slot he does not play. */
export const AUCTION2_OUT_OF_POSITION_PENALTY = 1;

type Auction2FormationName = Exclude<FormationName, '2-2-2'>;

/** The slots of each line, left to right as the manager looks up the pitch. */
export const AUCTION2_FORMATION_SLOTS: Record<Auction2FormationName, Record<PositionGroup, readonly Auction2Position[]>> = {
  '4-3-3': { GK: ['GK'], DEF: ['LB', 'CB', 'CB', 'RB'], MID: ['CM', 'CM', 'CM'], FWD: ['LW', 'ST', 'RW'] },
  '4-4-2': { GK: ['GK'], DEF: ['LB', 'CB', 'CB', 'RB'], MID: ['LM', 'CM', 'CM', 'RM'], FWD: ['ST', 'ST'] },
  '3-5-2': { GK: ['GK'], DEF: ['CB', 'CB', 'CB'], MID: ['LM', 'CM', 'CM', 'CM', 'RM'], FWD: ['ST', 'ST'] },
  // Lineup-only shapes (see AUCTION2_LINEUP_FORMATIONS).
  '4-2-3-1': { GK: ['GK'], DEF: ['LB', 'CB', 'CB', 'RB'], MID: ['LM', 'CDM', 'CAM', 'CDM', 'RM'], FWD: ['ST'] },
  '4-5-1': { GK: ['GK'], DEF: ['LB', 'CB', 'CB', 'RB'], MID: ['LM', 'CM', 'CM', 'CM', 'RM'], FWD: ['ST'] },
  '3-4-3': { GK: ['GK'], DEF: ['CB', 'CB', 'CB'], MID: ['LM', 'CM', 'CM', 'RM'], FWD: ['LW', 'ST', 'RW'] },
  '5-3-2': { GK: ['GK'], DEF: ['LB', 'CB', 'CB', 'CB', 'RB'], MID: ['CM', 'CM', 'CM'], FWD: ['ST', 'ST'] },
  '4-1-2-1-2': { GK: ['GK'], DEF: ['LB', 'CB', 'CB', 'RB'], MID: ['CM', 'CDM', 'CAM', 'CM'], FWD: ['ST', 'ST'] },
  '5-4-1': { GK: ['GK'], DEF: ['LB', 'CB', 'CB', 'CB', 'RB'], MID: ['LM', 'CM', 'CM', 'RM'], FWD: ['ST'] },
};

/** The positions at home in each slot: a holding or attacking midfielder is a central midfielder, a winger plays wide midfield on his side. */
const SLOT_FITS: Record<Auction2Position, readonly Auction2Position[]> = {
  GK: ['GK'],
  CB: ['CB'],
  LB: ['LB'],
  RB: ['RB'],
  CDM: ['CDM', 'CM'],
  CM: ['CM', 'CDM', 'CAM'],
  CAM: ['CAM', 'CM'],
  LM: ['LM', 'LW'],
  RM: ['RM', 'RW'],
  LW: ['LW', 'LM'],
  RW: ['RW', 'RM'],
  ST: ['ST'],
};

/** The positions that mean anything in a line. A card filed in a line none of its positions belong to is not judged there. */
export const AUCTION2_LINE_POSITIONS: Record<PositionGroup, readonly Auction2Position[]> = {
  GK: ['GK'],
  DEF: ['CB', 'LB', 'RB'],
  MID: ['CDM', 'CM', 'CAM', 'LM', 'RM', 'LW', 'RW'],
  FWD: ['ST', 'LW', 'RW', 'LM', 'RM'],
};

/** Is this a position of the line? A winger belongs to the midfield and to the attack. */
export function positionInLine(position: Auction2Position, line: PositionGroup): boolean {
  return AUCTION2_LINE_POSITIONS[line].includes(position);
}

export function isAuction2Position(value: unknown): value is Auction2Position {
  return typeof value === 'string' && (AUCTION2_POSITIONS as readonly string[]).includes(value);
}

export function slotsOf(formation: FormationName, line: PositionGroup, count: number): readonly Auction2Position[] | null {
  const slots = (AUCTION2_FORMATION_SLOTS as Partial<Record<FormationName, Record<PositionGroup, readonly Auction2Position[]>>>)[formation]?.[line];
  return slots && slots.length === count ? slots : null;
}

/** The positions a card is judged on in its line: none when it has none on file, so it is at home anywhere there. */
export function positionsOf(footballer: Pick<AuctionFootballer, 'position' | 'altPositions' | 'positionGroup'>): Auction2Position[] {
  const all = [footballer.position, ...(footballer.altPositions ?? [])].filter(isAuction2Position);
  return [...new Set(all)].filter((position) => AUCTION2_LINE_POSITIONS[footballer.positionGroup].includes(position));
}

export function playsSlot(footballer: Pick<AuctionFootballer, 'position' | 'altPositions' | 'positionGroup'>, slot: Auction2Position): boolean {
  const positions = positionsOf(footballer);
  return positions.length === 0 || positions.some((position) => SLOT_FITS[slot].includes(position));
}

export interface Auction2Placement {
  /** Which of the line's slots he stands in, left to right. */
  slotIndex: number;
  slot: Auction2Position;
  outOfPosition: boolean;
}

/**
 * Lays a line out: every player in a slot of his own, as many as possible in
 * one they play. Between equally good layouts the earliest signings are the
 * ones kept at home, then the leftmost slots are filled first, so the answer
 * is the same every time it is asked.
 * Returns one placement per player, in the order given; null when the
 * formation has no named slots for the line.
 */
export function arrangeLine(
  footballers: readonly Pick<AuctionFootballer, 'position' | 'altPositions' | 'positionGroup'>[],
  slots: readonly Auction2Position[] | null
): Auction2Placement[] | null {
  if (!slots || footballers.length > slots.length) return null;
  const fit = footballers.map((footballer) => {
    const positions = positionsOf(footballer);
    return slots.map((slot) => positions.length === 0 || positions.some((position) => SLOT_FITS[slot].includes(position)));
  });
  let best: number[] = [];
  let bestScore = -1;
  const taken = new Array<boolean>(slots.length).fill(false);
  const current: number[] = [];
  // Between layouts with as many players at home: the one that keeps the earliest signing at home, then the leftmost slots.
  const beatsBest = () => {
    for (let at = 0; at < current.length; at++) {
      const home = fit[at][current[at]];
      if (home !== fit[at][best[at]]) return home;
    }
    return false;
  };
  const place = (at: number, score: number) => {
    // Everyone at home: layouts are tried from the left, so none after this one is better.
    if (bestScore === footballers.length) return;
    // Even with every player still to place at home, this branch cannot match the best.
    if (score + (footballers.length - at) < bestScore) return;
    if (at === footballers.length) {
      if (score > bestScore || beatsBest()) { best = [...current]; bestScore = score; }
      return;
    }
    for (let slot = 0; slot < slots.length; slot++) {
      if (taken[slot]) continue;
      taken[slot] = true;
      current.push(slot);
      place(at + 1, score + (fit[at][slot] ? 1 : 0));
      current.pop();
      taken[slot] = false;
    }
  };
  place(0, 0);
  return best.map((slotIndex, at) => ({ slotIndex, slot: slots[slotIndex], outOfPosition: !fit[at][slotIndex] }));
}

/** A line's ratings as they count on the pitch: a point off for each player out of position. */
export function lineRatings(
  footballers: readonly AuctionFootballer[],
  formation: FormationName,
  line: PositionGroup,
  required: number,
  ratingOf: (footballer: AuctionFootballer) => number
): number[] {
  const fielded = footballers.slice(0, required);
  // A lineup the manager set himself is taken as he set it.
  if (fielded.length > 0 && fielded.every((footballer) => footballer.placed)) {
    return fielded.map((footballer) => ratingOf(footballer) - (footballer.placed?.penalty ?? 0));
  }
  const placements = arrangeLine(fielded, slotsOf(formation, line, required));
  return fielded.map((footballer, at) => ratingOf(footballer) - (placements?.[at].outOfPosition ? AUCTION2_OUT_OF_POSITION_PENALTY : 0));
}

/** What a player gives up in a line next to his own (a forward in midfield), and two lines away (a forward in defence). */
export const AUCTION2_NEXT_LINE_PENALTY = 3;
export const AUCTION2_FAR_LINE_PENALTY = 6;
/** An outfield player in goal, or a goalkeeper out of it. */
export const AUCTION2_GOALKEEPER_SWAP_PENALTY = 15;

const LINE_ORDER: readonly PositionGroup[] = ['GK', 'DEF', 'MID', 'FWD'];

/**
 * The rating points a player loses in a slot of a lineup the manager set by hand. Nothing in a slot he plays
 * (a winger is at home in wide midfield, whichever line that slot is in); a point for another slot of his own
 * line; more the further the slot's line is from his own.
 */
export function slotPenalty(
  footballer: Pick<AuctionFootballer, 'position' | 'altPositions' | 'positionGroup'>,
  slot: Auction2Position,
  line: PositionGroup
): number {
  const own = footballer.positionGroup;
  if (own === line) return playsSlot(footballer, slot) ? 0 : AUCTION2_OUT_OF_POSITION_PENALTY;
  if (own === 'GK' || line === 'GK') return AUCTION2_GOALKEEPER_SWAP_PENALTY;
  // Outside his line every position on his card counts, alternates in other lines included (a defender who also plays holding midfield).
  const declared = [footballer.position, ...(footballer.altPositions ?? [])].filter(isAuction2Position);
  if (declared.some((position) => SLOT_FITS[slot].includes(position))) return 0;
  return Math.abs(LINE_ORDER.indexOf(own) - LINE_ORDER.indexOf(line)) === 1 ? AUCTION2_NEXT_LINE_PENALTY : AUCTION2_FAR_LINE_PENALTY;
}

/** The slots of a shape in lineup order: the goalkeeper, then each line left to right, defence first. */
export function lineupSlots(formation: FormationName): { line: PositionGroup; slotIndex: number; slot: Auction2Position }[] | null {
  const slots = (AUCTION2_FORMATION_SLOTS as Partial<Record<FormationName, Record<PositionGroup, readonly Auction2Position[]>>>)[formation];
  if (!slots) return null;
  return LINE_ORDER.flatMap((line) => slots[line].map((slot, slotIndex) => ({ line, slotIndex, slot })));
}

/**
 * The team a manager's own lineup puts on the pitch: the shape he chose, each player in the line of the slot
 * he was given (whatever line his card belongs to) and marked with what that slot costs him.
 * Null when the order is not exactly the squad, one player per slot.
 */
export function fieldLineup(team: AuctionTeam, shape: AuctionFormation, order: readonly string[]): AuctionTeam | null {
  const slots = lineupSlots(shape.name);
  const squad = LINE_ORDER.flatMap((line) => team.slots[line]);
  if (!slots || order.length !== slots.length || squad.length !== slots.length) return null;
  const byId = new Map(squad.map((footballer) => [footballer.id, footballer]));
  if (byId.size !== squad.length || new Set(order).size !== order.length || order.some((id) => !byId.has(id))) return null;
  const fielded: Record<PositionGroup, AuctionFootballer[]> = { GK: [], DEF: [], MID: [], FWD: [] };
  slots.forEach(({ line, slotIndex, slot }, at) => {
    const footballer = byId.get(order[at]) as AuctionFootballer;
    fielded[line].push({ ...footballer, placed: { slotIndex, slot, penalty: slotPenalty(footballer, slot, line) } });
  });
  return { formation: shape, slots: fielded };
}
