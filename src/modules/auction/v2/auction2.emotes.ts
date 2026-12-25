import { logger } from '../../../core/logger.js';
import { sql } from '../../../db/index.js';
import { AUCTION2_FREE_REACTIONS, AUCTION2_REACTIONS, type Auction2Reaction } from './auction2.constants.js';

const READ_MS = 1_500;

/**
 * What a manager may send to the auction room. Three faces are everybody's; the word emotes come from the store
 * (owner 2026-12-25; not on sale yet). Nothing needs changing here when they are: a store product whose metadata says
 * `{"auctionEmotes": ["overpaid", "steal"]}` unlocks those for whoever has it in his inventory.
 */
export async function ownedAuctionEmotes(userIds: readonly string[]): Promise<Map<string, Auction2Reaction[]>> {
  let timer: NodeJS.Timeout | undefined;
  // The table is waiting to start: a slow answer is no answer.
  const late = new Promise<Map<string, Auction2Reaction[]>>((resolve) => { timer = setTimeout(() => resolve(new Map()), READ_MS); });
  return Promise.race([readOwned(userIds), late]).finally(() => clearTimeout(timer));
}

async function readOwned(userIds: readonly string[]): Promise<Map<string, Auction2Reaction[]>> {
  const owned = new Map<string, Auction2Reaction[]>();
  if (userIds.length === 0) return owned;
  try {
    const rows = await sql<{ user_id: string; emotes: unknown }[]>`
      SELECT ui.user_id::text AS user_id, p.metadata->'auctionEmotes' AS emotes
      FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id
      WHERE ui.user_id = ANY(${[...userIds]}::uuid[]) AND ui.quantity > 0 AND p.metadata ? 'auctionEmotes'`;
    for (const row of rows) {
      const kinds = AUCTION2_REACTIONS.filter((kind) => Array.isArray(row.emotes) && row.emotes.includes(kind));
      owned.set(row.user_id, [...new Set([...(owned.get(row.user_id) ?? []), ...kinds])]);
    }
  } catch (error) {
    // The faces are left to everybody; a table never waits or fails for an emote.
    logger.warn({ err: error }, 'Auction 2.0: the emotes of a table could not be read');
  }
  return owned;
}

/** Everything this seat may send. */
export const emotesOf = (seat: { emotes?: readonly string[] }): Auction2Reaction[] => (
  AUCTION2_REACTIONS.filter((kind) => AUCTION2_FREE_REACTIONS.includes(kind) || Boolean(seat.emotes?.includes(kind)))
);
