/**
 * The moments of a ranked game a player can have a celebration of their own for, and the celebrations there are for
 * each (the Dark Arts: played with the rival in them). The server knows only their names; the scenes are the web's.
 * The same lists are in the web's features/zone-match/dark-arts/moments.ts.
 */

/** Kickoff's goal celebrations of the pack. They are ordinary celebrations (store products of the zone_match game, equipped in the locker); so do a won Tic Tac Toe board, a goal in the Auction's league and its title. */
export const DARK_ART_GOALS = ['binday', 'funeral', 'selfie', 'tissue', 'eyetest', 'nap', 'shower', 'crime', 'clown', 'baby', 'watchagain', 'kickme'] as const;

export const MOMENTS = {
  kickoffSave: ['nottoday', 'autograph'],
  kickoffWon: ['doormat'],
  // (The auction has none of its own, owner 12-26: it plays the others', owner 12-28.)
  auctionWon: ['stamp', 'undernose'],
  auctionGoal: DARK_ART_GOALS,
  auctionTitle: DARK_ART_GOALS,
  gridSquare: ['stamp', 'undernose'],
  // (Nothing yet: the game plays one here once there is.)
  gridMiss: [],
  gridWon: DARK_ART_GOALS,
} as const satisfies Record<string, readonly string[]>;
export type Moment = keyof typeof MOMENTS;
export const MOMENT_IDS = Object.keys(MOMENTS) as [Moment, ...Moment[]];

/** What a seat plays at each moment: the one equipped, or everything owned for it when none is (the screens take turns). */
export type SeatMoments = Partial<Record<Moment, string[]>>;

export const KICKOFF_MOMENTS = ['kickoffSave', 'kickoffWon'] as const satisfies readonly Moment[];
export const AUCTION_MOMENTS = ['auctionWon', 'auctionGoal', 'auctionTitle'] as const satisfies readonly Moment[];
export const GRID_MOMENTS = ['gridSquare', 'gridMiss', 'gridWon'] as const satisfies readonly Moment[];
