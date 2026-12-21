import { sql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import type { CosmeticSlot, GameItemProductType } from '../store/store.types.js';

export interface GameItemInventoryRow {
  product_id: string;
  slug: string;
  type: GameItemProductType;
  metadata: Json;
  quantity: number;
}

export type LoadoutValues = Record<CosmeticSlot, string | null>;

export const zoneItemsRepo = {
  /** The user's owned cosmetics of one game, whatever their sale status. */
  async listGameItemInventory(userId: string, game: string): Promise<GameItemInventoryRow[]> {
    return sql<GameItemInventoryRow[]>`
      SELECT ui.product_id, sp.slug, sp.type, sp.metadata, ui.quantity
      FROM user_inventory ui
      JOIN store_products sp ON sp.id = ui.product_id
      WHERE ui.user_id = ${userId}
        AND sp.type = 'cosmetic'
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
};
