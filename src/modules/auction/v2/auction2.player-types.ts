import type { Auction2Position } from './auction2.positions.js';

/**
 * What kind of player he is, next to how good he is. A type moves points between his attributes: a poacher finishes
 * better than his rating and creates worse. Every type is worth about the same over a season of matches (measured in
 * tests/auction/auction2-match-engine.test.ts), so the rating stays the one number that says how good a player is; the
 * type says which squads, tactics and opponents he suits.
 *
 * The types are rules and live here. Which player is which type is content. A player without one is all-round.
 */
export interface Auction2Attributes {
  pace: number;
  finishing: number;
  creating: number;
  defending: number;
  heading: number;
  keeping: number;
  /** His shot from outside the box: how good it is, next to his finishing. */
  distance: number;
}

const type = (moves: Partial<Auction2Attributes>): Auction2Attributes => ({ pace: 0, finishing: 0, creating: 0, defending: 0, heading: 0, keeping: 0, distance: 0, ...moves });

export const AUCTION2_PLAYER_TYPES = {
  all_round: type({}),
  // Goalkeepers
  shot_stopper: type({ keeping: 0.8, pace: -4 }),
  sweeper_keeper: type({ keeping: -0.8, pace: 5 }),
  // Defenders
  stopper: type({ defending: 1.5, heading: 5, pace: -5, creating: -1 }),
  cover: type({ pace: 6, defending: -1.2, heading: -4 }),
  ball_player: type({ creating: 4, defending: -0.6, heading: -1 }),
  wing_back: type({ pace: 3.5, creating: 1.5, defending: -1.7 }),
  // Midfielders
  destroyer: type({ defending: 1.8, creating: -2, finishing: -4 }),
  playmaker: type({ creating: 2.2, defending: -0.8, pace: -2.5 }),
  engine: type({ pace: 3, defending: 0.4, creating: -1.6 }),
  goal_midfielder: type({ finishing: 5, creating: -2.6, defending: -0.4 }),
  long_range: type({ distance: 14, creating: -0.8, defending: -0.4 }),
  // Wide players and forwards
  speedster: type({ pace: 7, creating: -1.4, finishing: -0.4, heading: -4 }),
  creator: type({ creating: 2, finishing: -3.5 }),
  inside_forward: type({ finishing: 4, creating: -2.2, heading: -2 }),
  poacher: type({ finishing: 6, creating: -3.4, heading: 1 }),
  target_man: type({ heading: 10, pace: -5, creating: -1.2 }),
} as const satisfies Record<string, Auction2Attributes>;

export type Auction2PlayerType = keyof typeof AUCTION2_PLAYER_TYPES;

/**
 * Which chances find him, as a share of what his place on the pitch gives him: a poacher lives in the box and does not
 * shoot from thirty yards, a sprinter is played through. It moves chances between team-mates and creates none.
 */
export const AUCTION2_TYPE_CHANCES: Partial<Record<Auction2PlayerType, Partial<Record<'through_ball' | 'box' | 'cutback' | 'cross' | 'long_shot' | 'corner', number>>>> = {
  poacher: { box: 1.5, cutback: 1.4, through_ball: 1.1, long_shot: 0.25 },
  target_man: { cross: 1.3, corner: 1.2, long_shot: 0.5, through_ball: 0.7 },
  speedster: { through_ball: 1.7, long_shot: 0.8 },
  inside_forward: { cutback: 1.3, long_shot: 1.4 },
  creator: { box: 0.85 },
  playmaker: { box: 0.7, cutback: 0.8 },
  goal_midfielder: { box: 1.6, cutback: 1.5, long_shot: 0.9 },
  long_range: { long_shot: 3.2 },
};

export const isAuction2PlayerType = (value: unknown): value is Auction2PlayerType => (
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(AUCTION2_PLAYER_TYPES, value)
);

/** Whether a player of this position can be this type: a goalkeeper is no poacher. */
export const typeFitsPosition = (playerType: Auction2PlayerType, position: Auction2Position | null): boolean => (
  playerType === 'all_round' || (position !== null && AUCTION2_TYPES_OF[position].includes(playerType))
);

const FULL_BACK = ['wing_back', 'cover', 'stopper'] as const;
const WIDE = ['speedster', 'creator', 'inside_forward', 'long_range'] as const;

/** The types that make sense for a position, besides all-round. */
export const AUCTION2_TYPES_OF: Record<Auction2Position, readonly Auction2PlayerType[]> = {
  GK: ['shot_stopper', 'sweeper_keeper'],
  CB: ['stopper', 'cover', 'ball_player'],
  LB: FULL_BACK, RB: FULL_BACK,
  CDM: ['destroyer', 'playmaker', 'engine', 'long_range'],
  CM: ['playmaker', 'engine', 'goal_midfielder', 'destroyer', 'long_range'],
  CAM: ['playmaker', 'goal_midfielder', 'creator', 'long_range'],
  LM: WIDE, RM: WIDE, LW: WIDE, RW: WIDE,
  ST: ['poacher', 'target_man', 'speedster', 'creator'],
};
