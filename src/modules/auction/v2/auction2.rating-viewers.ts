import { config } from '../../../core/config.js';
import type { Auction2MatchState } from './auction2.types.js';

/**
 * The accounts (AUCTION_RATING_VIEWERS: user ids) shown the rating of the player on the block from the moment the lot
 * opens, at ranked tables. Everyone else sees it once he is sold. Empty: nobody.
 */
const viewers = new Set(config.AUCTION_RATING_VIEWERS);

export const seesOpenRatings = (state: Pick<Auction2MatchState, 'origin'>, userId: string | null | undefined): boolean => (
  Boolean(userId) && (state.origin ?? 'queue') === 'queue' && viewers.has(userId!)
);

/** Whether one of them is seated here (a computer seat never counts). */
export const hasRatingViewer = (state: Pick<Auction2MatchState, 'origin' | 'seats'>): boolean => (
  viewers.size > 0 && state.seats.some((seat) => !seat.isBot && seesOpenRatings(state, seat.userId))
);
