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
}

const type = (moves: Partial<Auction2Attributes>): Auction2Attributes => ({ pace: 0, finishing: 0, creating: 0, defending: 0, heading: 0, keeping: 0, ...moves });

export const AUCTION2_PLAYER_TYPES = {
  all_round: type({}),
  // Goalkeepers
  shot_stopper: type({ keeping: 0.8, pace: -4 }),
  sweeper_keeper: type({ keeping: -0.8, pace: 5 }),
  // Defenders
  stopper: type({ defending: 1.5, heading: 5, pace: -5, creating: -2.5 }),
  cover: type({ pace: 6, defending: -1.2, heading: -4 }),
  ball_player: type({ creating: 8, defending: -1, heading: -1 }),
  wing_back: type({ pace: 4, creating: 4, defending: -3.5 }),
  // Midfielders
  destroyer: type({ defending: 4, creating: -4.5, finishing: -4 }),
  playmaker: type({ creating: 4.5, defending: -2, pace: -4 }),
  engine: type({ pace: 3, defending: 1, creating: -3 }),
  goal_midfielder: type({ finishing: 8, creating: -1, defending: -1.5 }),
  // Wide players and forwards
  speedster: type({ pace: 8, creating: -1.5, finishing: -1.5, heading: -4 }),
  creator: type({ creating: 4, finishing: -4 }),
  inside_forward: type({ finishing: 4, creating: -2.5, heading: -2 }),
  poacher: type({ finishing: 6, creating: -4, heading: 1 }),
  target_man: type({ heading: 10, finishing: 0, pace: -5, creating: 0 }),
} as const satisfies Record<string, Auction2Attributes>;

export type Auction2PlayerType = keyof typeof AUCTION2_PLAYER_TYPES;

export const isAuction2PlayerType = (value: unknown): value is Auction2PlayerType => (
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(AUCTION2_PLAYER_TYPES, value)
);

const FULL_BACK = ['wing_back', 'cover', 'stopper'] as const;
const WIDE = ['speedster', 'creator', 'inside_forward'] as const;

/** The types that make sense for a position, besides all-round. */
export const AUCTION2_TYPES_OF: Record<Auction2Position, readonly Auction2PlayerType[]> = {
  GK: ['shot_stopper', 'sweeper_keeper'],
  CB: ['stopper', 'cover', 'ball_player'],
  LB: FULL_BACK, RB: FULL_BACK,
  CDM: ['destroyer', 'playmaker', 'engine'],
  CM: ['playmaker', 'engine', 'goal_midfielder', 'destroyer'],
  CAM: ['playmaker', 'goal_midfielder', 'creator'],
  LM: WIDE, RM: WIDE, LW: WIDE, RW: WIDE,
  ST: ['poacher', 'target_man', 'speedster', 'creator'],
};
