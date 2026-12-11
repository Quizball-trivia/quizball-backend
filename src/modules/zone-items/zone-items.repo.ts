import { sql, type TransactionSql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { storeRepo } from '../store/store.repo.js';
import type { CosmeticSlot, GameItemProductType } from '../store/store.types.js';

export interface GameItemInventoryRow {
  product_id: string;
  slug: string;
  type: GameItemProductType;
  metadata: Json;
  quantity: number;
}

export type LoadoutValues = Record<CosmeticSlot, string | null>;

export interface ZoneItemSpendInput {
  matchId: string;
  userId: string;
  /** The room command that used the item (room_commands.command_id). */
  commandId: string;
  productId: string;
}

export interface RestoredSpend {
  user_id: string;
  product_id: string;
}

export const zoneItemsRepo = {
  /** The user's owned game items of one game (helplines with counts, cosmetics), whatever their sale status. */
  async listGameItemInventory(userId: string, game: string): Promise<GameItemInventoryRow[]> {
    return sql<GameItemInventoryRow[]>`
      SELECT ui.product_id, sp.slug, sp.type, sp.metadata, ui.quantity
      FROM user_inventory ui
      JOIN store_products sp ON sp.id = ui.product_id
      WHERE ui.user_id = ${userId}
        AND sp.type IN ('helpline', 'cosmetic')
        AND sp.metadata->>'game' = ${game}
    `;
  },

  async getLoadout(userId: string, game: string): Promise<LoadoutValues | null> {
    const [row] = await sql<LoadoutValues[]>`
      SELECT celebration, ball, tifo FROM user_game_loadouts WHERE user_id = ${userId} AND game = ${game}
    `;
    return row ?? null;
  },

  /** Writes only the given slots (null = the free default); slots left out keep their stored value. */
  async updateLoadoutSlots(userId: string, game: string, changes: Partial<LoadoutValues>): Promise<void> {
    const has = (slot: keyof LoadoutValues) => Object.prototype.hasOwnProperty.call(changes, slot);
    await sql`
      INSERT INTO user_game_loadouts (user_id, game, celebration, ball, tifo, updated_at)
      VALUES (${userId}, ${game}, ${changes.celebration ?? null}, ${changes.ball ?? null}, ${changes.tifo ?? null}, now())
      ON CONFLICT (user_id, game) DO UPDATE SET
        celebration = CASE WHEN ${has('celebration')}::boolean THEN EXCLUDED.celebration ELSE user_game_loadouts.celebration END,
        ball = CASE WHEN ${has('ball')}::boolean THEN EXCLUDED.ball ELSE user_game_loadouts.ball END,
        tifo = CASE WHEN ${has('tifo')}::boolean THEN EXCLUDED.tifo ELSE user_game_loadouts.tifo END,
        updated_at = now()
    `;
  },

  /** KEY SHARE on the users rows, in id order: the first lock of every writer of a user's game items. */
  async lockUsersInTx(tx: TransactionSql, userIds: string[]): Promise<void> {
    const ids = [...new Set(userIds)].sort();
    if (ids.length === 0) return;
    await tx.unsafe(`SELECT id FROM users WHERE id = ANY($1::uuid[]) ORDER BY id FOR KEY SHARE`, [ids]);
  },

  async hasGrant(userId: string, grantKey: string): Promise<boolean> {
    const [row] = await sql<Array<{ one: number }>>`
      SELECT 1 AS one FROM user_item_grants WHERE user_id = ${userId} AND grant_key = ${grantKey}
    `;
    return Boolean(row);
  },

  /** True when this call wrote the marker (a concurrent writer waits on the key, then sees it and gets false). */
  async insertGrantInTx(tx: TransactionSql, userId: string, grantKey: string): Promise<boolean> {
    const rows = await tx.unsafe<Array<{ user_id: string }>>(
      `INSERT INTO user_item_grants (user_id, grant_key) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING user_id`,
      [userId, grantKey]
    );
    return rows.length > 0;
  },

  async recordSpendInTx(tx: TransactionSql, spend: ZoneItemSpendInput): Promise<void> {
    await tx.unsafe(
      `INSERT INTO zone_item_spends (match_id, user_id, command_id, product_id) VALUES ($1, $2, $3, $4)`,
      [spend.matchId, spend.userId, spend.commandId, spend.productId]
    );
  },

  /**
   * Gives back every item used in a cancelled match, once: the spends are stamped restored_at in the same statement
   * that selects them, so a second (or concurrent) call finds nothing left to restore.
   */
  async restoreSpendsForMatchInTx(tx: TransactionSql, matchId: string): Promise<RestoredSpend[]> {
    const restored = await tx.unsafe<RestoredSpend[]>(
      `
      UPDATE zone_item_spends
      SET restored_at = now()
      WHERE match_id = $1
        AND restored_at IS NULL
      RETURNING user_id, product_id
      `,
      [matchId]
    );
    // Users first (as purchases and spends), then one upsert per (user, product) in id order: no lock cycles.
    await this.lockUsersInTx(tx, restored.map((spend) => spend.user_id));
    const counts = new Map<string, { userId: string; productId: string; quantity: number }>();
    for (const spend of restored) {
      const key = `${spend.user_id}:${spend.product_id}`;
      const entry = counts.get(key) ?? { userId: spend.user_id, productId: spend.product_id, quantity: 0 };
      entry.quantity += 1;
      counts.set(key, entry);
    }
    for (const key of [...counts.keys()].sort()) {
      const { userId, productId, quantity } = counts.get(key)!;
      await storeRepo.upsertInventoryInTx(tx, userId, productId, quantity);
    }
    return restored;
  },
};
