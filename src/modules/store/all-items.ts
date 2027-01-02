import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';

/**
 * The team's own test accounts (ALL_ITEMS_USER_IDS: user ids; empty: nobody). They hold everything on sale, for coins or
 * for money, without buying it: each product goes into their inventory as an ordinary item, so every game and screen
 * reads it as owned, and no purchase is written, so no sale is counted. Auction packs are not inventory: pack-access
 * asks here. What can only be earned is left out (its "X % own this" and its numbered copies are other players').
 */
const accounts = config.ALL_ITEMS_USER_IDS;
const holders = new Set(accounts);

export const holdsAllItems = (userId: string): boolean => holders.has(userId);

/** Adds what they do not hold yet. Returns the rows added. */
export async function giveAllItems(userIds: readonly string[] = accounts): Promise<number> {
  if (userIds.length === 0) return 0;
  const added = await sql`
    INSERT INTO user_inventory (user_id, product_id, quantity)
    SELECT u.id, p.id, 1
    FROM users u CROSS JOIN store_products p
    WHERE u.id = ANY(${[...userIds]}::uuid[]) AND NOT u.is_guest AND NOT u.is_ai AND NOT u.is_deleted AND u.deleted_at IS NULL
      AND p.is_active AND p.type IN ('avatar', 'cosmetic')
      AND COALESCE(p.metadata->>'acquire', 'buy') <> 'earn' AND NOT p.metadata @> '{"rewardOnly":true}'
    ON CONFLICT (user_id, product_id) DO NOTHING`;
  return added.count;
}

/** Again now and then: a product put on sale while the server runs reaches them too. */
const EVERY_MS = 10 * 60_000;
let timer: ReturnType<typeof setInterval> | null = null;
let running: Promise<unknown> | null = null;

const tick = () => {
  if (running) return;
  running = giveAllItems()
    .then((items) => { if (items > 0) logger.info({ items }, 'Test accounts given the items on sale'); })
    .catch((error: unknown) => logger.warn({ err: error }, 'Test accounts not given the items on sale'))
    .finally(() => { running = null; });
};

export function startAllItemsSweeper(): void {
  if (timer || accounts.length === 0) return;
  tick();
  timer = setInterval(tick, EVERY_MS);
  timer.unref();
}

export async function stopAllItemsSweeper(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  if (running) await running;
}
