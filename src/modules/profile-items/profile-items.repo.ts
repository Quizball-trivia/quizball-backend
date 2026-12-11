import { sql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { PROFILE_ITEMS_GAME } from '../store/store.types.js';

export interface ProfileLoadoutRow {
  card_animation: string | null;
  card_animation_on: boolean;
}

export interface ProfileCosmeticInventoryRow {
  product_id: string;
  slug: string;
  metadata: Json;
}

export const profileItemsRepo = {
  /** The user's owned profile cosmetics, whatever their sale status. */
  async listOwnedCosmetics(userId: string): Promise<ProfileCosmeticInventoryRow[]> {
    return sql<ProfileCosmeticInventoryRow[]>`
      SELECT ui.product_id, sp.slug, sp.metadata
      FROM user_inventory ui
      JOIN store_products sp ON sp.id = ui.product_id
      WHERE ui.user_id = ${userId}
        AND sp.type = 'cosmetic'
        AND sp.metadata->>'game' = ${PROFILE_ITEMS_GAME}
    `;
  },

  async getLoadout(userId: string): Promise<ProfileLoadoutRow | null> {
    const [row] = await sql<ProfileLoadoutRow[]>`
      SELECT card_animation, card_animation_on FROM user_profile_loadouts WHERE user_id = ${userId}
    `;
    return row ?? null;
  },

  /** Writes only the given fields; the others keep their stored value (a new row starts off, with the free default). */
  async updateCardAnimation(userId: string, changes: { animation?: string | null; on?: boolean }): Promise<void> {
    const hasAnimation = changes.animation !== undefined;
    const hasOn = changes.on !== undefined;
    await sql`
      INSERT INTO user_profile_loadouts (user_id, card_animation, card_animation_on, updated_at)
      VALUES (${userId}, ${changes.animation ?? null}, ${changes.on ?? false}, now())
      ON CONFLICT (user_id) DO UPDATE SET
        card_animation = CASE WHEN ${hasAnimation}::boolean THEN EXCLUDED.card_animation ELSE user_profile_loadouts.card_animation END,
        card_animation_on = CASE WHEN ${hasOn}::boolean THEN EXCLUDED.card_animation_on ELSE user_profile_loadouts.card_animation_on END,
        updated_at = now()
    `;
  },
};
