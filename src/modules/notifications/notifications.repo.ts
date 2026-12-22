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
    // The feed is ordered letters first, then newest first. A letter leads for
    // as long as it exists (unread, and the 3 days after it was read), so newer
    // rows cannot push it out of the first page, which is all the clients load.
    // "Is a letter" never changes for a row, so pages stay consistent when a
    // letter is closed between two of them.
    //
    // Cursor: (created_at, id) of the last row of the previous page. Without
    // the id tiebreaker, two rows sharing a created_at could straddle a page
    // boundary and be skipped. With `beforeId` the cursor row is looked up to
    // learn whether it was a letter; a cursor row that is gone, or `before` on
    // its own (the older timestamp-only contract), is read as an ordinary row.
    const after = options.before
      ? options.beforeId
        ? sql`AND (${isLetter()}::int, created_at, id) < (
            COALESCE((
              SELECT ${isLetter()}::int FROM notifications
              WHERE id = ${options.beforeId}::uuid AND user_id = ${userId}
            ), 0),
            ${options.before}::timestamptz,
            ${options.beforeId}::uuid
          )`
        : sql`AND NOT ${isLetter()} AND created_at < ${options.before}`
      : sql``;
    return sql<NotificationRow[]>`
      SELECT *
      FROM notifications
      WHERE user_id = ${userId}
        ${after}
      ORDER BY ${isLetter()} DESC, created_at DESC, id DESC
      LIMIT ${options.limit}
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
