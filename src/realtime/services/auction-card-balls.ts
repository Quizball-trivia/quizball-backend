import { randomInt } from 'node:crypto';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { isSeason3ItemsEnabled } from '../../modules/store/game-items.js';
import { ZONE_MATCH_GAME } from '../../modules/store/store.types.js';
import type { AuctionBotSeatProfile } from './auction-bot-selection.service.js';

let catalogue: { until: number; ids: string[] } | undefined;

async function activeBalls(): Promise<string[]> {
  if (catalogue && catalogue.until > Date.now()) return catalogue.ids;
  const rows = await sql<Array<{ item: string }>>`
    SELECT DISTINCT metadata->>'itemId' AS item FROM store_products
    WHERE is_active AND type = 'cosmetic' AND metadata->>'game' = ${ZONE_MATCH_GAME}
      AND metadata->>'slot' = 'ball' AND metadata->>'itemId' <> 'classic'`;
  catalogue = { until: Date.now() + 300_000, ids: rows.map((r) => r.item) };
  return catalogue.ids;
}

// Match-only display art. Choose once before saving the seats, independently of the gameplay RNG.
// Anonymous practice seats keep the same free ball as guest players.
export async function dressAuctionBots(bots: AuctionBotSeatProfile[], anonymous: boolean): Promise<AuctionBotSeatProfile[]> {
  if (anonymous || !bots.length || !isSeason3ItemsEnabled()) return bots;
  try {
    const ids = await activeBalls();
    if (!ids.length) return bots;
    return bots.map((bot) => randomInt(4) === 0 ? { ...bot, ballId: ids[randomInt(ids.length)] } : bot);
  } catch (error) {
    logger.warn({ error }, 'Auction ball catalogue unavailable');
    return bots;
  }
}
