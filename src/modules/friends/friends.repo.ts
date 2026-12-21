import { sql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import type { FriendStatus, FriendRequestStatus } from './friends.schemas.js';

// Pending friend requests older than 14 days are treated as expired (see
// pg_cron job in 20260513140000_friend_requests_expiration.sql). The
// `fr.created_at > NOW() - INTERVAL '14 days'` filter is repeated in each
// pending-request query so users stop seeing expired ones immediately,
// without waiting for the cron sweep.

export interface SocialPlayerRow {
  id: string;
  nickname: string | null;
  avatar_url: string | null;
  avatar_customization: Json | null;
  total_xp: number;
  pending_deletion_at: string | null;
  ranked_rp: number | null;
  ranked_tier: string | null;
  ranked_placement_status: 'unplaced' | 'in_progress' | 'placed' | null;
  ranked_placement_played: number | null;
  ranked_placement_required: number | null;
  ranked_placement_wins: number | null;
  ranked_current_win_streak: number | null;
  ranked_last_ranked_match_at: string | null;
}

export interface FriendRequestRow {
  id: string;
  sender_user_id: string;
  receiver_user_id: string;
  status: FriendRequestStatus;
  created_at: string;
  updated_at: string;
}

export interface FriendRequestListRow extends SocialPlayerRow {
  request_id: string;
  created_at: string;
}

export interface PendingAiFriendRequestRow {
  id: string;
  receiver_user_id: string;
  created_at: string;
}

function normalizePair(userAId: string, userBId: string) {
  return userAId < userBId
    ? { userLowId: userAId, userHighId: userBId }
    : { userLowId: userBId, userHighId: userAId };
}

export const friendsRepo = {
  async getRelationshipStatuses(
    viewerUserId: string,
    candidateUserIds: string[],
  ): Promise<Map<string, FriendStatus>> {
    if (candidateUserIds.length === 0) {
      return new Map();
    }

    const rows = await sql<Array<{ user_id: string; status: FriendStatus }>>`
      WITH candidates AS (
        SELECT UNNEST(${sql.array(candidateUserIds)}::uuid[]) AS user_id
      )
      SELECT
        c.user_id,
        CASE
          WHEN EXISTS (
            SELECT 1
            FROM friendships f
            WHERE (
              f.user_low_id = LEAST(${viewerUserId}::uuid, c.user_id)
              AND f.user_high_id = GREATEST(${viewerUserId}::uuid, c.user_id)
            )
          ) THEN 'friends'
          WHEN EXISTS (
            SELECT 1
            FROM friend_requests fr
            WHERE fr.sender_user_id = ${viewerUserId}
              AND fr.receiver_user_id = c.user_id
              AND fr.status = 'pending'
              AND fr.created_at > NOW() - INTERVAL '14 days'
          ) THEN 'pending_sent'
          WHEN EXISTS (
            SELECT 1
            FROM friend_requests fr
            WHERE fr.sender_user_id = c.user_id
              AND fr.receiver_user_id = ${viewerUserId}
              AND fr.status = 'pending'
              AND fr.created_at > NOW() - INTERVAL '14 days'
          ) THEN 'pending_received'
          ELSE 'none'
        END AS status
      FROM candidates c
    `;

    return new Map(rows.map((row) => [row.user_id, row.status]));
  },

  async listFriends(userId: string): Promise<SocialPlayerRow[]> {
    return sql<SocialPlayerRow[]>`
      SELECT
        u.id,
        u.nickname,
        u.avatar_url,
        u.avatar_customization,
        u.total_xp,
        u.pending_deletion_at,
        rp.rp AS ranked_rp,
        rp.tier AS ranked_tier,
        rp.placement_status AS ranked_placement_status,
        rp.placement_played AS ranked_placement_played,
        rp.placement_required AS ranked_placement_required,
        rp.placement_wins AS ranked_placement_wins,
        rp.current_win_streak AS ranked_current_win_streak,
        rp.last_ranked_match_at AS ranked_last_ranked_match_at
      FROM friendships f
      JOIN users u
        ON u.id = CASE
          WHEN f.user_low_id = ${userId}::uuid THEN f.user_high_id
          ELSE f.user_low_id
        END
      LEFT JOIN ranked_profiles rp ON rp.user_id = u.id
      WHERE (f.user_low_id = ${userId}::uuid
        OR f.user_high_id = ${userId}::uuid)
        AND u.is_deleted = false
        AND u.deleted_at IS NULL
      ORDER BY rp.rp DESC NULLS LAST, u.nickname ASC NULLS LAST
    `;
  },

  async listIncomingRequests(userId: string): Promise<FriendRequestListRow[]> {
    return sql<FriendRequestListRow[]>`
      SELECT
        fr.id AS request_id,
        fr.created_at,
        u.id,
        u.nickname,
        u.avatar_url,
        u.avatar_customization,
        u.total_xp,
        u.pending_deletion_at,
        rp.rp AS ranked_rp,
        rp.tier AS ranked_tier,
        rp.placement_status AS ranked_placement_status,
        rp.placement_played AS ranked_placement_played,
        rp.placement_required AS ranked_placement_required,
        rp.placement_wins AS ranked_placement_wins,
        rp.current_win_streak AS ranked_current_win_streak,
        rp.last_ranked_match_at AS ranked_last_ranked_match_at
      FROM friend_requests fr
      JOIN users u ON u.id = fr.sender_user_id
      LEFT JOIN ranked_profiles rp ON rp.user_id = u.id
      WHERE fr.receiver_user_id = ${userId}
        AND fr.status = 'pending'
        AND fr.created_at > NOW() - INTERVAL '14 days'
        AND u.is_deleted = false
        AND u.deleted_at IS NULL
      ORDER BY fr.created_at DESC
    `;
  },

  async listOutgoingRequests(userId: string): Promise<FriendRequestListRow[]> {
    return sql<FriendRequestListRow[]>`
      SELECT
        fr.id AS request_id,
        fr.created_at,
        u.id,
        u.nickname,
        u.avatar_url,
        u.avatar_customization,
        u.total_xp,
        u.pending_deletion_at,
        rp.rp AS ranked_rp,
        rp.tier AS ranked_tier,
        rp.placement_status AS ranked_placement_status,
        rp.placement_played AS ranked_placement_played,
        rp.placement_required AS ranked_placement_required,
        rp.placement_wins AS ranked_placement_wins,
        rp.current_win_streak AS ranked_current_win_streak,
        rp.last_ranked_match_at AS ranked_last_ranked_match_at
      FROM friend_requests fr
      JOIN users u ON u.id = fr.receiver_user_id
      LEFT JOIN ranked_profiles rp ON rp.user_id = u.id
      WHERE fr.sender_user_id = ${userId}
        AND fr.status = 'pending'
        AND fr.created_at > NOW() - INTERVAL '14 days'
        AND u.is_deleted = false
        AND u.deleted_at IS NULL
      ORDER BY fr.created_at DESC
    `;
  },

  async friendshipExists(userAId: string, userBId: string): Promise<boolean> {
    const { userLowId, userHighId } = normalizePair(userAId, userBId);
    const [row] = await sql<Array<{ exists: boolean }>>`
      SELECT EXISTS (
        SELECT 1
        FROM friendships
        WHERE user_low_id = ${userLowId}
          AND user_high_id = ${userHighId}
      ) AS exists
    `;
    return row?.exists ?? false;
  },

  async getPendingRequestBetween(userAId: string, userBId: string): Promise<FriendRequestRow | null> {
    const [row] = await sql<FriendRequestRow[]>`
      SELECT *
      FROM friend_requests
      WHERE status = 'pending'
        AND created_at > NOW() - INTERVAL '14 days'
        AND (
          (sender_user_id = ${userAId} AND receiver_user_id = ${userBId})
          OR (sender_user_id = ${userBId} AND receiver_user_id = ${userAId})
        )
      ORDER BY created_at DESC
      LIMIT 1
    `;
    return row ?? null;
  },

  /** Null when the receiver is an unreleased (staged) bot by the time the request would land. */
  async createFriendRequest(senderUserId: string, receiverUserId: string): Promise<FriendRequestRow | null> {
    // Run the expire-then-insert in one transaction. If a previous request
    // between this pair has aged past 14 days but the hourly cron hasn't run
    // yet, the bidirectional unique partial index would block this insert —
    // sweep those rows first so the new request can proceed.
    return sql.begin<FriendRequestRow | null>(async (tx) => {
      await tx.unsafe(
        `
        UPDATE friend_requests
        SET status = 'cancelled', updated_at = NOW()
        WHERE status = 'pending'
          AND created_at <= NOW() - INTERVAL '14 days'
          AND (
            (sender_user_id = $1 AND receiver_user_id = $2)
            OR (sender_user_id = $2 AND receiver_user_id = $1)
          )
        `,
        [senderUserId, receiverUserId]
      );
      // Bot batch deactivation stages bots under this row lock: either this request lands first (and keeps the bot
      // visible) or it sees the bot staged and stops. Taken after the sweep, in acceptRequest's order (request, users).
      const [receiver] = await tx.unsafe<{ staged: boolean }[]>(
        `SELECT (is_ai AND ai_kind = 'staged') AS staged FROM users WHERE id = $1 FOR SHARE`,
        [receiverUserId]
      );
      if (!receiver || receiver.staged) return null;
      const rows = await tx.unsafe<FriendRequestRow[]>(
        `
        INSERT INTO friend_requests (sender_user_id, receiver_user_id, status)
        VALUES ($1, $2, 'pending')
        RETURNING *
        `,
        [senderUserId, receiverUserId]
      );
      return rows[0];
    }) as Promise<FriendRequestRow | null>;
  },

  async getPendingRequestById(requestId: string): Promise<FriendRequestRow | null> {
    const [row] = await sql<FriendRequestRow[]>`
      SELECT *
      FROM friend_requests
      WHERE id = ${requestId}
        AND status = 'pending'
        AND created_at > NOW() - INTERVAL '14 days'
    `;
    return row ?? null;
  },

  async listPendingAiFriendRequests(): Promise<PendingAiFriendRequestRow[]> {
    return sql<PendingAiFriendRequestRow[]>`
      SELECT
        fr.id,
        fr.receiver_user_id,
        fr.created_at
      FROM friend_requests fr
      JOIN users receiver ON receiver.id = fr.receiver_user_id
      WHERE fr.status = 'pending'
        -- Bound the scan: ignored requests stay pending forever, and anything
        -- older than the 6h max accept delay can only be an ignore or a
        -- persistently failing accept.
        AND fr.created_at > NOW() - INTERVAL '3 days'
        AND receiver.is_ai = true
        AND receiver.ai_kind IS DISTINCT FROM 'staged'
        AND receiver.is_deleted = false
        AND receiver.deleted_at IS NULL
        AND receiver.pending_deletion_at IS NULL
      -- Random order: with an oldest-first slice, a backlog of ignored-but-
      -- still-pending rows larger than the limit would starve newer requests.
      ORDER BY random()
      LIMIT 500
    `;
  },

  async acceptRequest(
    requestId: string,
    receiverUserId: string
  ): Promise<'accepted' | 'not_found' | 'inactive_user'> {
    return sql.begin<'accepted' | 'not_found' | 'inactive_user'>(async (tx) => {
      const requestRows = await tx.unsafe<FriendRequestRow[]>(
        `
        SELECT *
        FROM friend_requests
        WHERE id = $1
          AND receiver_user_id = $2
          AND status = 'pending'
          AND created_at > NOW() - INTERVAL '14 days'
        FOR UPDATE
        `,
        [requestId, receiverUserId]
      );

      const request = requestRows[0];
      if (!request) {
        return 'not_found';
      }

      // Lock both users so a deletion request racing with this accept can't slip
      // through between the SELECT and the INSERT.
      const userRows = await tx.unsafe<Array<{ id: string; is_deleted: boolean; deleted_at: string | null; pending_deletion_at: string | null }>>(
        `
        SELECT id, is_deleted, deleted_at, pending_deletion_at
        FROM users
        WHERE id IN ($1, $2)
        FOR UPDATE
        `,
        [request.sender_user_id, request.receiver_user_id]
      );

      const eitherInactive =
        userRows.length < 2 ||
        userRows.some((u) => u.is_deleted || u.deleted_at !== null || u.pending_deletion_at !== null);
      if (eitherInactive) {
        return 'inactive_user';
      }

      const { userLowId, userHighId } = normalizePair(request.sender_user_id, request.receiver_user_id);

      await tx.unsafe(
        `
        INSERT INTO friendships (user_low_id, user_high_id)
        VALUES ($1, $2)
        ON CONFLICT (user_low_id, user_high_id) DO NOTHING
        `,
        [userLowId, userHighId]
      );

      await tx.unsafe(
        `
        UPDATE friend_requests
        SET status = 'accepted', updated_at = NOW()
        WHERE id = $1
        `,
        [requestId]
      );

      await tx.unsafe(
        `
        UPDATE friend_requests
        SET status = 'cancelled', updated_at = NOW()
        WHERE status = 'pending'
          AND id <> $1
          AND (
            (sender_user_id = $2 AND receiver_user_id = $3)
            OR (sender_user_id = $3 AND receiver_user_id = $2)
          )
        `,
        [requestId, request.sender_user_id, request.receiver_user_id]
      );

      return 'accepted';
    });
  },

  async declineRequest(requestId: string, receiverUserId: string): Promise<boolean> {
    const [row] = await sql<Array<{ id: string }>>`
      UPDATE friend_requests
      SET status = 'declined', updated_at = NOW()
      WHERE id = ${requestId}
        AND receiver_user_id = ${receiverUserId}
        AND status = 'pending'
        AND created_at > NOW() - INTERVAL '14 days'
      RETURNING id
    `;
    return Boolean(row);
  },

  async cancelRequest(requestId: string, senderUserId: string): Promise<boolean> {
    const [row] = await sql<Array<{ id: string }>>`
      UPDATE friend_requests
      SET status = 'cancelled', updated_at = NOW()
      WHERE id = ${requestId}
        AND sender_user_id = ${senderUserId}
        AND status = 'pending'
        AND created_at > NOW() - INTERVAL '14 days'
      RETURNING id
    `;
    return Boolean(row);
  },

  async removeFriend(userId: string, friendUserId: string): Promise<boolean> {
    const { userLowId, userHighId } = normalizePair(userId, friendUserId);
    const [row] = await sql<Array<{ id: string }>>`
      DELETE FROM friendships
      WHERE user_low_id = ${userLowId}
        AND user_high_id = ${userHighId}
      RETURNING id
    `;
    return Boolean(row);
  },
};
