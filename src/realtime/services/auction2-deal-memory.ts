import { logger } from '../../core/logger.js';
import { POSITION_GROUPS } from '../../modules/auction/auction.constants.js';
import { dealKeyOf } from '../../modules/auction/v2/auction2.packs.js';
import type { Auction2CardPool } from '../../modules/auction/v2/auction2.types.js';
import { getRedisClient } from '../redis.js';

/**
 * What a player was dealt lately, so the next table is not dealt the same faces: the pack and the deck of each of
 * his last matches. Players asked for this (2026-12-24): a handful of cards came up match after match. It is only
 * ever a preference: nothing here can stop a match, and with Redis away a table is dealt as it was before.
 */

/** How many of a player's last matches are remembered. */
export const AUCTION2_DEAL_MEMORY_MATCHES = 3;
/** Kept this long without a new match: a player back after two weeks is dealt from scratch. */
const DEAL_MEMORY_TTL_SECONDS = 14 * 24 * 60 * 60;
/** The most cards one table deals around, whoever sits at it: the match's state carries the list. */
export const AUCTION2_DEAL_MEMORY_MAX_KEYS = 800;

const dealMemoryKey = (userId: string) => `auction2:dealt:${userId}`;

interface RememberedDeal { pack: string; cards: string[] }

export interface Auction2RecentDeals {
  /** Every card these players were dealt in their remembered matches (`dealKeyOf`), the latest matches first. */
  avoidCardKeys: string[];
  /** The pack each of them played last. */
  lastPackIds: string[];
}

const NOTHING: Auction2RecentDeals = Object.freeze({ avoidCardKeys: [], lastPackIds: [] }) as Auction2RecentDeals;

function parseDeal(raw: string): RememberedDeal | null {
  try {
    const deal = JSON.parse(raw) as Partial<RememberedDeal> | null;
    if (!deal || typeof deal.pack !== 'string' || !Array.isArray(deal.cards)) return null;
    return { pack: deal.pack, cards: deal.cards.filter((card): card is string => typeof card === 'string') };
  } catch {
    return null;
  }
}

/** What the people at a table were dealt lately. Never throws: an unknown past is an empty one. */
export async function recentAuction2Deals(userIds: readonly string[]): Promise<Auction2RecentDeals> {
  const redis = getRedisClient();
  if (!redis?.isOpen || userIds.length === 0) return NOTHING;
  try {
    const histories = await Promise.all([...new Set(userIds)].map(async (userId) => (
      (await redis.lRange(dealMemoryKey(userId), 0, AUCTION2_DEAL_MEMORY_MATCHES - 1)).flatMap((raw) => parseDeal(raw) ?? [])
    )));
    const lastPackIds = [...new Set(histories.flatMap((deals) => (deals[0] ? [deals[0].pack] : [])))];
    // Everyone's latest match first, so a list cut to size keeps what was seen most recently.
    const keys = new Set<string>();
    for (let match = 0; match < AUCTION2_DEAL_MEMORY_MATCHES; match++) {
      for (const deals of histories) for (const card of deals[match]?.cards ?? []) if (keys.size < AUCTION2_DEAL_MEMORY_MAX_KEYS) keys.add(card);
    }
    return { avoidCardKeys: [...keys], lastPackIds };
  } catch (error) {
    logger.warn({ err: error }, 'Auction 2.0: could not read what a table was dealt lately');
    return NOTHING;
  }
}

/** The cards a match can put up, as a player's memory writes them down. */
export function dealKeysOfPool(pool: Auction2CardPool): string[] {
  return POSITION_GROUPS.flatMap((position) => (pool[position] ?? []).map((card) => dealKeyOf(card.id)));
}

/** Writes a new match down for each of its human players. Best effort: a miss only means one match is forgotten. */
export async function rememberAuction2Deal(userIds: readonly string[], packId: string, pool: Auction2CardPool): Promise<void> {
  const redis = getRedisClient();
  const cards = dealKeysOfPool(pool);
  if (!redis?.isOpen || userIds.length === 0 || cards.length === 0) return;
  const entry = JSON.stringify({ pack: packId, cards } satisfies RememberedDeal);
  try {
    await Promise.all([...new Set(userIds)].map(async (userId) => {
      const key = dealMemoryKey(userId);
      // One transaction: a list written without its expiry would outlive the two weeks.
      await redis.multi().lPush(key, entry).lTrim(key, 0, AUCTION2_DEAL_MEMORY_MATCHES - 1).expire(key, DEAL_MEMORY_TTL_SECONDS).exec();
    }));
  } catch (error) {
    logger.warn({ err: error }, 'Auction 2.0: could not write down what a table was dealt');
  }
}
