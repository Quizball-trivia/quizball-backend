/**
 * Auction Points (AP) a queue match pays by finishing place, per engine. Never negative: a bad auction costs nothing.
 * Kept apart from the persistence services so read paths (recent matches) can use it without the realtime layer.
 */
export const AUCTION_POINTS_BY_PLACEMENT: Readonly<Record<number, number>> = { 1: 50, 2: 30, 3: 10 };

/** Auction 2.0: champion, beaten finalist, third, fourth. */
export const AUCTION2_POINTS_BY_RANK: Readonly<Record<number, number>> = { 1: 50, 2: 30, 3: 15, 4: 5 };

/** What a finished auction paid this seat: null outside the queue (friend lobbies pay no AP), 0 for a forfeit. */
export function auctionPointsEarned(input: { version: 1 | 2; origin: string | null; placement: number | null; forfeited: boolean }): number | null {
  if (input.origin !== 'queue') return null;
  if (input.forfeited || input.placement === null) return 0;
  const table = input.version === 2 ? AUCTION2_POINTS_BY_RANK : AUCTION_POINTS_BY_PLACEMENT;
  return table[input.placement] ?? 0;
}
