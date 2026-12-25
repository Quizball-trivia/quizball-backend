import { boughtEmotesOrNone } from '../../emotes/emotes.service.js';
import { AUCTION2_FREE_REACTIONS, AUCTION2_REACTIONS, type Auction2Reaction } from './auction2.constants.js';

const READ_MS = 1_500;

/**
 * What a manager may send to the auction room. Three faces are everybody's; the word emotes and the Dark Arts come
 * from the store (owner 2026-12-25; not on sale yet). Nothing needs changing here when they are: see boughtEmotes.
 */
export async function ownedAuctionEmotes(userIds: readonly string[]): Promise<Map<string, Auction2Reaction[]>> {
  let timer: NodeJS.Timeout | undefined;
  // The table is waiting to start: a slow answer is no answer.
  const late = new Promise<Map<string, Auction2Reaction[]>>((resolve) => { timer = setTimeout(() => resolve(new Map()), READ_MS); });
  return Promise.race([readOwned(userIds), late]).finally(() => clearTimeout(timer));
}

async function readOwned(userIds: readonly string[]): Promise<Map<string, Auction2Reaction[]>> {
  // The faces are left to everybody; a table never waits or fails for an emote.
  const bought = await boughtEmotesOrNone(userIds);
  return new Map([...bought].map(([userId, names]) => [userId, AUCTION2_REACTIONS.filter((kind) => names.includes(kind))]));
}

/** Everything this seat may send. */
export const emotesOf = (seat: { emotes?: readonly string[] }): Auction2Reaction[] => (
  AUCTION2_REACTIONS.filter((kind) => AUCTION2_FREE_REACTIONS.includes(kind) || Boolean(seat.emotes?.includes(kind)))
);
