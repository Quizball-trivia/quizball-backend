import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { isUuid } from '../badges/badges.repo.js';
import { isDarkArtsTester } from '../moments/dark-arts-testers.js';
import { EMOTES, EMOTE_EVERY_MS, isEmoteLine } from './emotes.constants.js';

/**
 * Every emote these players have bought: a store product whose metadata says `{"emotes": ["yawn", "robbed"]}` (or, for
 * the Auction's own words, `{"auctionEmotes": ["steal"]}`) unlocks those for whoever has it in his inventory. Names no
 * game knows are the caller's to leave out.
 */
export async function boughtEmotes(userIds: readonly string[]): Promise<Map<string, string[]>> {
  const bought = new Map<string, string[]>(userIds.filter(isDarkArtsTester).map((id) => [id, [...EMOTES]]));
  const accounts = userIds.filter((id) => isUuid(id) || !isDarkArtsTester(id));
  if (accounts.length === 0) return bought;
  const rows = await sql<{ user_id: string; emotes: unknown; auction_emotes: unknown }[]>`
    SELECT ui.user_id::text AS user_id, p.metadata->'emotes' AS emotes, p.metadata->'auctionEmotes' AS auction_emotes
    FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id
    WHERE ui.user_id = ANY(${accounts}::uuid[]) AND ui.quantity > 0 AND (p.metadata ? 'emotes' OR p.metadata ? 'auctionEmotes')`;
  for (const row of rows) {
    const names = [row.emotes, row.auction_emotes].flatMap((list) => (Array.isArray(list) ? list : [])).filter((name): name is string => typeof name === 'string');
    bought.set(row.user_id, [...new Set([...(bought.get(row.user_id) ?? []), ...names])]);
  }
  return bought;
}

/** The same, for a match that goes on whatever the answer: a failure is nothing bought. */
export async function boughtEmotesOrNone(userIds: readonly string[]): Promise<Map<string, string[]>> {
  try {
    return await boughtEmotes(userIds);
  } catch (error) {
    logger.warn({ err: error }, 'The emotes of a match could not be read');
    return new Map();
  }
}

const MAX_KEPT = 5_000;
const KEEP_MS = 3 * 60 * 60_000;
const sentLines = new Map<string, { at: number; kinds: Set<string> }>();
const lastSent = new Map<string, number>();
const prune = <T>(map: Map<string, T>, atOf: (value: T) => number, now: number, olderThan: number) => {
  if (map.size > MAX_KEPT) for (const [key, value] of map) if (now - atOf(value) > olderThan) map.delete(key);
};

/** A line is said once per match: twice is spam. False when this player has said it already. Moves have no such limit. */
export function firstTimeSaid(matchId: string, userId: string, kind: string, now = Date.now()): boolean {
  if (!isEmoteLine(kind)) return true;
  const key = `${matchId}:${userId}`;
  const said = sentLines.get(key) ?? { at: now, kinds: new Set<string>() };
  if (said.kinds.has(kind)) return false;
  said.kinds.add(kind);
  said.at = now;
  sentLines.set(key, said);
  prune(sentLines, (entry) => entry.at, now, KEEP_MS);
  return true;
}

/** One emote per player every two seconds. A little under what the screen keeps to: a tap on the beat is not lost to the network. */
export function emoteDue(matchId: string, userId: string, now = Date.now()): boolean {
  const key = `${matchId}:${userId}`;
  if (now - (lastSent.get(key) ?? 0) < EMOTE_EVERY_MS - 200) return false;
  lastSent.set(key, now);
  prune(lastSent, (at) => at, now, 60_000);
  return true;
}
