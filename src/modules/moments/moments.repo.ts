import { sql } from '../../db/index.js';
import type { Moment } from './moments.constants.js';

const isMissingTable = (error: unknown) => (error as { code?: string }).code === '42P01';

export const momentsRepo = {
  /**
   * The celebrations these players own: a store product whose metadata says `{"celebrations": ["moneyrain", "caught"]}`
   * unlocks those, and one of Kickoff's celebration products its own.
   */
  async owned(userIds: readonly string[]): Promise<{ user_id: string; ids: string[] }[]> {
    const rows = await sql<{ user_id: string; celebrations: unknown; item: string | null }[]>`
      SELECT ui.user_id::text AS user_id, p.metadata->'celebrations' AS celebrations,
             CASE WHEN p.type = 'cosmetic' AND p.metadata->>'slot' = 'celebration' THEN p.metadata->>'itemId' END AS item
      FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id
      WHERE ui.user_id = ANY(${[...userIds]}::uuid[]) AND ui.quantity > 0
        AND (p.metadata ? 'celebrations' OR (p.type = 'cosmetic' AND p.metadata->>'slot' = 'celebration'))`;
    return rows.map((row) => ({
      user_id: row.user_id,
      ids: [...(Array.isArray(row.celebrations) ? row.celebrations : []), row.item].filter((id): id is string => typeof id === 'string'),
    }));
  },

  /** What they have equipped. (No table yet: nobody has chosen.) */
  async picks(userIds: readonly string[]): Promise<{ user_id: string; moment: string; item_id: string }[]> {
    try {
      return await sql<{ user_id: string; moment: string; item_id: string }[]>`
        SELECT user_id::text AS user_id, moment, item_id FROM user_moment_celebrations WHERE user_id = ANY(${[...userIds]}::uuid[])`;
    } catch (error) {
      if (isMissingTable(error)) return [];
      throw error;
    }
  },

  /** Equips one for a moment; null: none (everything owned for it takes turns). */
  async setPick(userId: string, moment: Moment, itemId: string | null): Promise<void> {
    if (itemId === null) await sql`DELETE FROM user_moment_celebrations WHERE user_id = ${userId} AND moment = ${moment}`;
    else {
      await sql`
        INSERT INTO user_moment_celebrations (user_id, moment, item_id) VALUES (${userId}, ${moment}, ${itemId})
        ON CONFLICT (user_id, moment) DO UPDATE SET item_id = EXCLUDED.item_id, updated_at = now()`;
    }
  },
};
