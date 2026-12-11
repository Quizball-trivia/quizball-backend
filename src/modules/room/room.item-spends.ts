import type { TransactionSql } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { zoneHelplineSlug } from '../store/game-items.js';
import { storeRepo } from '../store/store.repo.js';
import { ZONE_MATCH_HELPLINE_IDS, type ZoneMatchHelplineId } from '../store/store.types.js';
import { zoneItemsRepo } from '../zone-items/zone-items.repo.js';
import { zoneItemsService } from '../zone-items/zone-items.service.js';
import type { AnyRoomEngine } from './room.engine.js';
import type { RoomSeatRow } from './room.repo.js';

/**
 * Season 3 items in a room match (the zone match's owned helplines): the spend ledger zone_item_spends, written in the
 * same transactions as the match.
 * - A command that uses an item takes it from the seat's inventory and records the spend in the command's own,
 *   replay-checked transaction; a seat without it has the command refused and nothing is written.
 * - A match that ends cancelled gives every unrestored spend back, exactly once (restored_at), in its finish transaction.
 * - A match that completes (forfeits included) keeps its spends, except items that never took effect (engine.unspent).
 */

export type ItemSpender = Pick<typeof zoneItemsService, 'spendHelplineInTx'>;

const isHelplineId = (id: string): id is ZoneMatchHelplineId => (ZONE_MATCH_HELPLINE_IDS as readonly string[]).includes(id);

/**
 * Uses the item the accepted command spent (engine.consume), in the command's transaction. True when nothing was used,
 * the seat is a bot (bots never use items up), or the item was taken and recorded; false when the seat doesn't own it.
 */
export async function consumeSeatItem(
  tx: TransactionSql,
  input: { engine: Pick<AnyRoomEngine, 'consume'>; matchId: string; commandId: string; seat: Pick<RoomSeatRow, 'user_id' | 'seat' | 'is_ai'>; before: unknown; after: unknown; command: unknown },
  spender: ItemSpender = zoneItemsService,
): Promise<boolean> {
  const used = input.engine.consume?.(input.before as never, input.after as never, input.seat.seat!, input.command);
  if (!used || input.seat.is_ai) return true;
  if (!isHelplineId(used.itemId)) return false;
  return spender.spendHelplineInTx(tx, { matchId: input.matchId, userId: input.seat.user_id, commandId: input.commandId, helplineId: used.itemId });
}

/** A cancelled match: every item its seats used comes back (once, however often a cancel runs). */
export async function restoreCancelledSpends(tx: TransactionSql, matchId: string): Promise<number> {
  const restored = await zoneItemsService.restoreSpendsForMatchInTx(tx, matchId);
  if (restored.length > 0) logger.info({ matchId, items: restored.length }, 'Room match cancelled: items given back');
  return restored.length;
}

/**
 * Cancelled matches with spends never given back — one cancelled by a replica without this code (a deploy), or before
 * the restore ran: each is given back now, under its match lock, exactly once (restored_at). Returns how many matches.
 */
export async function restoreOrphanedSpends(withTx: <T>(work: (tx: TransactionSql) => Promise<T>) => Promise<T>, limit = 20): Promise<number> {
  const { sql } = await import('../../db/index.js');
  const rows = await sql<Array<{ match_id: string }>>`
    SELECT DISTINCT s.match_id FROM zone_item_spends s JOIN room_matches m ON m.id = s.match_id
    WHERE s.restored_at IS NULL AND m.status = 'cancelled'
    LIMIT ${limit}`;
  let done = 0;
  for (const { match_id: matchId } of rows) {
    const restored = await withTx(async (tx) => {
      const [locked] = await tx.unsafe<Array<{ status: string }>>(`SELECT status FROM room_matches WHERE id = $1 FOR UPDATE`, [matchId]);
      return locked?.status === 'cancelled' ? restoreCancelledSpends(tx, matchId) : 0;
    });
    if (restored > 0) done += 1;
  }
  return done;
}

/**
 * A completed match: the items that never took effect (a Shuffle Press with no next question) come back — that one
 * spend, once (restored_at), in the finish transaction.
 */
export async function restoreUnspentItems(tx: TransactionSql, matchId: string, items: ReadonlyArray<{ userId: string; itemId: string }>): Promise<number> {
  let count = 0;
  for (const { userId, itemId } of items) {
    if (!isHelplineId(itemId)) continue;
    const product = await storeRepo.getProductBySlugInTx(tx, zoneHelplineSlug(itemId), true);
    if (!product) continue;
    // Users before inventory, as every writer of game items.
    await zoneItemsRepo.lockUsersInTx(tx, [userId]);
    const rows = await tx.unsafe<Array<{ id: string }>>(
      `
      UPDATE zone_item_spends SET restored_at = now()
      WHERE id = (
        SELECT id FROM zone_item_spends
        WHERE match_id = $1 AND user_id = $2 AND product_id = $3 AND restored_at IS NULL
        ORDER BY created_at DESC
        LIMIT 1
      )
      RETURNING id
      `,
      [matchId, userId, product.id],
    );
    if (rows.length === 0) continue;
    await storeRepo.upsertInventoryInTx(tx, userId, product.id, 1);
    count += 1;
  }
  if (count > 0) logger.info({ matchId, items: count }, 'Room match completed: unused items given back');
  return count;
}
