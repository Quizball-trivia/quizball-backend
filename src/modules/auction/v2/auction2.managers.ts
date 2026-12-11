/**
 * Managers: the last lot of the auction. Each brings one style of play, which
 * his side may use instead of the three ordinary tactics. A style moves the
 * lines by a few rating points; it has no match-up to win or lose.
 *
 * The styles are rules and live here. Which manager plays which style is
 * content and comes from the database.
 */
export const AUCTION2_MANAGER_STYLES = {
  tiki_taka: { gk: 0, def: 0, mid: 4, att: 0 },
  gegenpress: { gk: 0, def: -1, mid: 2, att: 3 },
  park_the_bus: { gk: 1, def: 5, mid: 0, att: -2 },
  catenaccio: { gk: 0, def: 3, mid: 1, att: 0 },
  total_football: { gk: 0, def: 1.5, mid: 1.5, att: 1.5 },
  counter_punch: { gk: 0, def: 2, mid: 0, att: 2 },
  wing_play: { gk: 0, def: -0.5, mid: 0, att: 4 },
  route_one: { gk: 1, def: 0, mid: 0, att: 3 },
  fortress: { gk: 4, def: 2, mid: 0, att: 0 },
  high_line: { gk: 0, def: -2, mid: 3, att: 3 },
  man_marking: { gk: 0, def: 3, mid: 2, att: -1 },
  joga_bonito: { gk: 0, def: -1.5, mid: 0, att: 5 },
} as const satisfies Record<string, { gk: number; def: number; mid: number; att: number }>;

export type Auction2ManagerStyle = keyof typeof AUCTION2_MANAGER_STYLES;

export const isAuction2ManagerStyle = (value: unknown): value is Auction2ManagerStyle => (
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(AUCTION2_MANAGER_STYLES, value)
);

export interface Auction2ManagerCard {
  id: string;
  name: string;
  imageUrl?: string | null;
  style: Auction2ManagerStyle;
}

/** A manager's identity among the cards a match has already put up. */
export const managerKeyOf = (manager: Pick<Auction2ManagerCard, 'id'>): string => `manager:${manager.id}`;
