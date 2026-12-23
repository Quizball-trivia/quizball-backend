import { sql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import type { I18nField } from '../../http/schemas/shared.js';
import type { NotificationType } from './notifications.schemas.js';

export interface NotificationRow {
  id: string;
  user_id: string;
  type: NotificationType;
  title: I18nField;
  body: I18nField | null;
  data: Record<string, unknown>;
  read_at: string | null;
  created_at: string;
}

export interface InsertNotificationParams {
  userId: string;
  type: NotificationType;
  title: I18nField;
  body?: I18nField | null;
  data?: Record<string, unknown>;
}

/**
 * A letter is an announcement its one player gets as a pop-up on the web
 * (`data.display = 'letter'`). Until that player closes it, it must survive
 * everything that clears ordinary rows: the bell's "mark all read", the
 * unread badge, the first page of the feed and the retention job (see the
 * `notifications_keep_unread_letters` migration).
 */
// `@>` and not `data->>'display' = 'letter'`: that comparison is NULL for a row
// without the key, and `NOT NULL` would drop every ordinary announcement.
const isLetter = () => sql`(type = 'announcement' AND data @> '{"display":"letter"}'::jsonb)`;
const MAX_LETTERS_SERVED = 50;

export const notificationsRepo = {
  async insert(params: InsertNotificationParams): Promise<NotificationRow> {
    const [row] = await sql<NotificationRow[]>`
      INSERT INTO notifications (user_id, type, title, body, data)
      VALUES (
        ${params.userId},
        ${params.type},
        ${sql.json(params.title as unknown as Json)},
        ${params.body ? sql.json(params.body as unknown as Json) : null},
        ${sql.json((params.data ?? {}) as unknown as Json)}
      )
      RETURNING *
    `;
    return row;
  },

  async listForUser(
    userId: string,
    options: { limit: number; before?: string; beforeId?: string }
  ): Promise<NotificationRow[]> {
    // The first page is every letter the player has, then the newest `limit`
    // ordinary rows. Letters are extra to `limit` and never appear on a later
    // page, so newer rows cannot push one out of the first page (all the
    // clients load), and a cursor is always an ordinary row: paging does not
    // depend on a letter still being unread, or still existing, between pages.
    //
    // Cursor: (created_at, id) of the last row of the previous page. Without
    // the id tiebreaker, two rows sharing a created_at could straddle a page
    // boundary and be skipped. `before` on its own keeps the older
    // timestamp-only contract.
    const ordinary = sql`
      SELECT *
      FROM notifications
      WHERE user_id = ${userId}
        AND NOT ${isLetter()}
        ${
          options.before
            ? options.beforeId
              ? sql`AND (created_at, id) < (${options.before}::timestamptz, ${options.beforeId}::uuid)`
              : sql`AND created_at < ${options.before}`
            : sql``
        }
      ORDER BY created_at DESC, id DESC
      LIMIT ${options.limit}
    `;
    if (options.before) return sql<NotificationRow[]>`${ordinary}`;
    // Letters are written one at a time by the team; the cap only bounds the
    // response, and takes unread ones first.
    return sql<NotificationRow[]>`
      SELECT id, user_id, type, title, body, data, read_at, created_at
      FROM (
        (
          SELECT *, 0 AS feed_group
          FROM notifications
          WHERE user_id = ${userId} AND ${isLetter()}
          ORDER BY (read_at IS NULL) DESC, created_at DESC, id DESC
          LIMIT ${MAX_LETTERS_SERVED}
        )
        UNION ALL
        (SELECT *, 1 AS feed_group FROM (${ordinary}) newest)
      ) feed
      ORDER BY feed_group, created_at DESC, id DESC
    `;
  },

  /** The bell badge. A letter is not counted: "mark all read" cannot clear it, so it would never reach zero. */
  async unreadCount(userId: string): Promise<number> {
    const [row] = await sql<{ count: number }[]>`
      SELECT COUNT(*)::int AS count
      FROM notifications
      WHERE user_id = ${userId} AND read_at IS NULL AND NOT ${isLetter()}
    `;
    return row?.count ?? 0;
  },

  /** Mark a single notification read. Returns true if it belonged to the user and was updated. */
  async markRead(userId: string, notificationId: string): Promise<boolean> {
    const result = await sql`
      UPDATE notifications
      SET read_at = NOW()
      WHERE id = ${notificationId} AND user_id = ${userId} AND read_at IS NULL
    `;
    return result.count > 0;
  },

  /**
   * Mark all of a user's unread notifications read, except letters: opening the
   * bell (web and the app do this on open) must not use up a letter the player
   * has not seen. Only `markRead` on the letter itself does. Returns how many were updated.
   */
  async markAllRead(userId: string): Promise<number> {
    const result = await sql`
      UPDATE notifications
      SET read_at = NOW()
      WHERE user_id = ${userId} AND read_at IS NULL AND NOT ${isLetter()}
    `;
    return result.count;
  },
};
