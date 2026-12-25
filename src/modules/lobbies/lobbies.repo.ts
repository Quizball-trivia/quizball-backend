import { config } from '../../core/config.js';
import { recordRoomLifecycle } from '../../core/room-lifecycle.js';
import type { RoomGameId } from '../room/room.types.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { ConflictError } from '../../core/errors.js';
import type { Json } from '../../db/types.js';
import {
  buildPossessionEligibilityHavingCounts,
  MATCHMAKING_CATEGORY_EXCLUSIONS,
  MCQ_HAS_IMAGE_CONDITIONS_NP_RAW,
  NORMALIZED_MCQ_PAYLOAD_LATERAL_RAW,
  RANKED_ELIGIBILITY_HAVING_COUNTS,
  VALID_PAYLOAD_CONDITIONS_NP_RAW,
} from '../../db/sql-fragments.js';
import type { DuelGameId } from '../duel/duel.types.js';
import { FRIENDLY_LOBBY_MAX_MEMBERS, lobbyCapacityByMode } from './lobby-modes.js';
import { ROOM_GAME_MAX_SEATS } from '../room/room.types.js';
import type {
  LobbyRow,
  LobbyWithJoinedAt,
  LobbyMemberRow,
  LobbyMemberWithUser,
  LobbyCategoryRow,
  LobbyCategoryWithDetails,
  LobbyCategoryBanRow,
  RankedLobbyContext,
} from './lobbies.types.js';

export interface CreateLobbyData {
  mode: 'friendly' | 'ranked';
  hostUserId: string;
  inviteCode: string | null;
  gameMode?: LobbyRow['game_mode'];
  /** Required with gameMode 'duel', null otherwise. */
  duelGame?: DuelGameId | null;
  /** Required with gameMode 'room_game', null otherwise. */
  roomGame?: RoomGameId | null;
  friendlyRandom?: boolean;
  friendlyCategoryAId?: string | null;
  friendlyCategoryBId?: string | null;
  isPublic?: boolean;
  displayName?: string;
  rankedContext?: RankedLobbyContext | null;
}

export interface CreateLobbyMemberData {
  userId: string;
  isReady: boolean;
}

export type FriendlyCategoryPool = 'mcq' | 'possession';

export interface WaitingLobbyDisconnect {
  token: string;
  expires_at: string;
}

function friendlyCategoryCoverageSql(minQuestions: number, pool: FriendlyCategoryPool) {
  if (pool === 'possession') {
    return {
      questionTypeFilter: sql`AND q.type IN ('mcq_single', 'put_in_order', 'clue_chain')`,
      having: buildPossessionEligibilityHavingCounts(minQuestions),
    };
  }

  return {
    questionTypeFilter: sql`AND q.type = 'mcq_single'`,
    having: sql`HAVING COUNT(*) >= ${minQuestions}`,
  };
}

function deriveLobbyDefaults(data: CreateLobbyData) {
  return {
    gameMode: data.gameMode ?? (data.mode === 'ranked' ? 'ranked_sim' : 'friendly_possession'),
    friendlyRandom: data.friendlyRandom ?? true,
    isPublic: data.isPublic ?? false,
    displayName: data.displayName ?? '',
  };
}

/** A category in a match pool, with the market fields the picker needs (see modules/markets). */
export interface PoolCategoryRow {
  id: string;
  name: Record<string, string>;
  icon: string | null;
  image_url: string | null;
  market: string | null;
  market_only: boolean;
}

function memberRows(lobbyId: string) {
  return sql<LobbyMemberWithUser[]>`
    SELECT lm.lobby_id, lm.user_id,
           (lm.is_ready AND lm.waiting_disconnect_token IS NULL) AS is_ready, lm.joined_at, lm.locale,
           COALESCE(pp.display_name, u.nickname) AS nickname,
           u.avatar_url, u.avatar_customization, u.favorite_club, u.is_ai, u.ai_kind, u.is_guest
    FROM lobby_members lm
    JOIN users u ON u.id = lm.user_id
    -- Partner players are shown under their partner name, never the internal handle in users.nickname.
    LEFT JOIN partner_players pp ON pp.user_id = u.id AND u.partner_slug IS NOT NULL
    WHERE lm.lobby_id = ${lobbyId}
    ORDER BY lm.joined_at ASC, lm.user_id
  `;
}

export type LobbyStateRow = LobbyRow & {
  snapshotAtMs?: number;
  snapshotMembers?: LobbyMemberWithUser[];
  snapshotPacks?: string[] | null;
};

export const lobbiesRepo = {
  async createLobby(data: CreateLobbyData): Promise<LobbyRow> {
    const { gameMode, friendlyRandom, isPublic, displayName } = deriveLobbyDefaults(data);
    const [row] = await sql<LobbyRow[]>`
      INSERT INTO lobbies (
        id,
        invite_code,
        mode,
        game_mode,
        duel_game,
        room_game,
        friendly_random,
        friendly_category_a_id,
        friendly_category_b_id,
        is_public,
        display_name,
        ranked_context,
        host_user_id,
        status
      )
      VALUES (
        gen_random_uuid(),
        ${data.inviteCode},
        ${data.mode},
        ${gameMode},
        ${data.duelGame ?? null},
        ${data.roomGame ?? null},
        ${friendlyRandom},
        ${data.friendlyCategoryAId ?? null},
        ${data.friendlyCategoryBId ?? null},
        ${isPublic},
        ${displayName},
        ${sql.json((data.rankedContext ?? null) as Json)},
        ${data.hostUserId},
        'waiting'
      )
      RETURNING *
    `;
    if (row) recordRoomLifecycle('created', row, { userId: data.hostUserId });
    return row;
  },

  /**
   * Creates a lobby and its initial roster atomically in one database round
   * trip. Ranked matchmaking used to acquire the app DB bulkhead three times
   * per pair (lobby + two members), which becomes the dominant queue at a
   * streamer-scale join burst even though each Postgres statement is fast.
   */
  async createLobbyWithMembers(
    data: CreateLobbyData,
    members: [CreateLobbyMemberData, CreateLobbyMemberData],
  ): Promise<LobbyRow> {
    const { gameMode, friendlyRandom, isPublic, displayName } = deriveLobbyDefaults(data);
    const [row] = await sql<LobbyRow[]>`
      WITH created_lobby AS (
        INSERT INTO lobbies (
          id,
          invite_code,
          mode,
          game_mode,
          duel_game,
          room_game,
          friendly_random,
          friendly_category_a_id,
          friendly_category_b_id,
          is_public,
          display_name,
          ranked_context,
          host_user_id,
          status
        )
        VALUES (
          gen_random_uuid(),
          ${data.inviteCode},
          ${data.mode},
          ${gameMode},
          ${data.duelGame ?? null},
          ${data.roomGame ?? null},
          ${friendlyRandom},
          ${data.friendlyCategoryAId ?? null},
          ${data.friendlyCategoryBId ?? null},
          ${isPublic},
          ${displayName},
          ${sql.json((data.rankedContext ?? null) as Json)},
          ${data.hostUserId},
          'waiting'
        )
        RETURNING *
      ),
      created_members AS (
        INSERT INTO lobby_members (lobby_id, user_id, is_ready)
        SELECT created_lobby.id, member.user_id::uuid, member.is_ready::boolean
        FROM created_lobby
        CROSS JOIN (VALUES
          (${members[0].userId}, ${members[0].isReady}),
          (${members[1].userId}, ${members[1].isReady})
        ) AS member(user_id, is_ready)
        RETURNING lobby_id
      )
      SELECT created_lobby.*
      FROM created_lobby
      CROSS JOIN (SELECT COUNT(*) FROM created_members) AS inserted_members
    `;
    if (row) recordRoomLifecycle('created', row, { userId: data.hostUserId });
    return row;
  },

  async getById(id: string, options?: { snapshot: true }): Promise<LobbyStateRow | null> {
    if (options?.snapshot) {
      // While sales are off, even deployments awaiting the entitlement migration can broadcast rooms.
      const packs = config.AUCTION_V2_ENABLED && config.AUCTION_PACKS_PAID && config.REAL_MONEY_ENABLED
        ? sql`CASE WHEN l.game_mode = 'auction' THEN ARRAY(
            SELECT DISTINCT e.pack_slug FROM auction_pack_entitlements e
            WHERE e.user_id = l.host_user_id AND e.revoked_at IS NULL ORDER BY e.pack_slug
          ) END`
        : sql`NULL::text[]`;
      // One statement on the primary. A delayed pool checkout or a slow flair lookup cannot assign
      // an earlier application timestamp to a newer roster, host, pack selection or entitlement set.
      const [row] = await sql<LobbyStateRow[]>`
        SELECT l.*, (EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::float8 AS "snapshotAtMs",
          COALESCE((SELECT jsonb_agg(m ORDER BY m.joined_at, m.user_id) FROM (${memberRows(id)}) m), '[]'::jsonb) AS "snapshotMembers",
          ${packs} AS "snapshotPacks"
        FROM lobbies l WHERE l.id = ${id}
      `;
      return row ?? null;
    }
    const [row] = await sql<LobbyRow[]>`
      SELECT * FROM lobbies WHERE id = ${id}
    `;
    return row ?? null;
  },

  /**
   * A friend room by invite code in any state (codes are unique over all rows): tells a refused join whether the room
   * ended, is mid-game or never existed, and whose room it was.
   */
  async findFriendlyRoomByInviteCode(
    inviteCode: string
  ): Promise<{ status: string; game_mode: string | null; duel_game: string | null; room_game: string | null; host_nickname: string | null; has_active_match: boolean } | null> {
    const [row] = await sql<{ status: string; game_mode: string | null; duel_game: string | null; room_game: string | null; host_nickname: string | null; has_active_match: boolean }[]>`
      SELECT l.status, l.game_mode, l.duel_game, l.room_game, u.nickname AS host_nickname,
        EXISTS (SELECT 1 FROM matches m WHERE m.lobby_id = l.id AND m.status = 'active') AS has_active_match
      FROM lobbies l
      LEFT JOIN users u ON u.id = l.host_user_id
      WHERE l.invite_code = ${inviteCode} AND l.mode = 'friendly'
    `;
    return row ?? null;
  },

  async getByInviteCode(inviteCode: string): Promise<LobbyRow | null> {
    const [row] = await sql<LobbyRow[]>`
      SELECT * FROM lobbies
      WHERE invite_code = ${inviteCode} AND status = 'waiting' AND mode = 'friendly'
    `;
    return row ?? null;
  },

  async findWaitingLobbyForUser(userId: string): Promise<LobbyRow | null> {
    const [row] = await sql<LobbyRow[]>`
      SELECT l.*
      FROM lobbies l
      JOIN lobby_members lm ON lm.lobby_id = l.id
      WHERE lm.user_id = ${userId}
        AND l.status = 'waiting'
      ORDER BY lm.joined_at DESC
      LIMIT 1
    `;
    return row ?? null;
  },

  async findOpenLobbyForUser(userId: string): Promise<LobbyRow | null> {
    const [row] = await sql<LobbyRow[]>`
      SELECT l.*
      FROM lobbies l
      JOIN lobby_members lm ON lm.lobby_id = l.id
      WHERE lm.user_id = ${userId}
        AND l.status IN ('waiting', 'active')
      ORDER BY lm.joined_at DESC
      LIMIT 1
    `;
    return row ?? null;
  },

  async listOpenLobbiesForUser(userId: string): Promise<LobbyWithJoinedAt[]> {
    return sql<LobbyWithJoinedAt[]>`
      SELECT l.*, lm.joined_at
      FROM lobbies l
      JOIN lobby_members lm ON lm.lobby_id = l.id
      WHERE lm.user_id = ${userId}
        AND l.status IN ('waiting', 'active')
      ORDER BY lm.joined_at DESC
    `;
  },

  async listOpenLobbiesForUsers(userIds: string[]): Promise<Map<string, LobbyWithJoinedAt[]>> {
    const uniqueUserIds = [...new Set(userIds)];
    const lobbiesByUserId = new Map(uniqueUserIds.map((userId) => [userId, [] as LobbyWithJoinedAt[]]));
    if (uniqueUserIds.length === 0) return lobbiesByUserId;

    const rows = await sql<Array<LobbyWithJoinedAt & { session_user_id: string }>>`
      SELECT lm.user_id AS session_user_id, l.*, lm.joined_at
      FROM lobby_members lm
      JOIN lobbies l ON l.id = lm.lobby_id
      WHERE lm.user_id = ANY(${sql.array(uniqueUserIds)}::uuid[])
        AND l.status IN ('waiting', 'active')
      ORDER BY lm.user_id, lm.joined_at DESC
    `;
    for (const { session_user_id: userId, ...lobby } of rows) {
      lobbiesByUserId.get(userId)?.push(lobby as LobbyWithJoinedAt);
    }
    return lobbiesByUserId;
  },

  /**
   * Turns a waiting room active only if it is exactly as the start read it: same host and options, the same people,
   * every one Ready. The member rows are locked first, so an Un-ready either commits before (the start is refused) or
   * waits and lands on a room that has started.
   */
  async claimWaitingRoomForStart(lobbyId: string, hostUserId: string, memberIds: readonly string[], roomOptions: unknown): Promise<boolean> {
    return sql.begin(async (tx) => {
      const members = await tx.unsafe<{ user_id: string; is_ready: boolean }[]>(
        `SELECT user_id, (is_ready AND waiting_disconnect_token IS NULL) AS is_ready FROM lobby_members WHERE lobby_id = $1 ORDER BY user_id FOR UPDATE`,
        [lobbyId]
      );
      const expected = new Set(memberIds);
      if (members.length !== expected.size || !members.every((member) => member.is_ready && expected.has(member.user_id))) return false;
      // A new member has no row to lock above. Serialize with addMember, then take a fresh snapshot
      // for the count so a join that committed while we waited cannot slip into an active room.
      await tx.unsafe('SELECT id FROM lobbies WHERE id = $1 FOR UPDATE', [lobbyId]);
      const [row] = await tx.unsafe<LobbyRow[]>(
        `UPDATE lobbies SET status = 'active', updated_at = NOW()
         WHERE id = $1 AND status = 'waiting' AND mode = 'friendly' AND game_mode = 'auction'
           AND host_user_id = $2 AND COALESCE(room_options, 'null'::jsonb) = $3::text::jsonb
           AND (SELECT count(*) FROM lobby_members WHERE lobby_id = $1) = $4
         RETURNING *`,
        [lobbyId, hostUserId, JSON.stringify(roomOptions ?? null), members.length]
      );
      if (row) recordRoomLifecycle('state_observed', row, { reason: 'game_started' });
      return row !== undefined;
    });
  },

  async setLobbyStatus(lobbyId: string, status: LobbyRow['status']): Promise<void> {
    const [row] = await sql<LobbyRow[]>`
      UPDATE lobbies
      SET status = ${status}, updated_at = NOW()
      WHERE id = ${lobbyId}
      RETURNING *
    `;
    if (row) recordRoomLifecycle('state_observed', row, { reason: status === 'active' ? 'game_started' : status === 'closed' ? 'room_closed' : 'room_reopened' });
  },

  /**
   * Undo the updated_at stamp a heal-triggered host transfer leaves on a
   * lobby that is still waiting: the remaining members abandoned it just the
   * same, and their own heal keys off this idle time.
   */
  async restoreWaitingIdleSince(lobbyId: string, updatedAt: string): Promise<void> {
    await sql`
      UPDATE lobbies
      SET updated_at = ${updatedAt}
      WHERE id = ${lobbyId} AND status = 'waiting'
    `;
  },

  async setHostUser(lobbyId: string, userId: string): Promise<void> {
    await sql`
      UPDATE lobbies
      SET host_user_id = ${userId}, updated_at = NOW()
      WHERE id = ${lobbyId}
    `;
  },

  /**
   * The host hands the room to another member. Same member→room lock order as Ready/options/start; refused unless the
   * caller still hosts this waiting room and the new host is a member who is here (not inside a disconnect grace).
   * `optionsFor` sees the room's game and options and returns replacement options when the new host cannot keep them
   * (an Auction pack they may not play): written in the same transaction, with everyone's Ready cleared.
   */
  async transferHost(
    lobbyId: string,
    fromUserId: string,
    toUserId: string,
    optionsFor?: (gameMode: LobbyRow['game_mode'], roomOptions: unknown) => Record<string, unknown> | undefined,
    deadlineAt?: number
  ): Promise<'ok' | 'not_member' | 'away' | 'not_host' | 'not_waiting' | 'expired'> {
    return sql.begin(async (transaction) => {
      const tx = transaction as unknown as typeof sql;
      const members = await tx<Array<{ user_id: string; away: boolean }>>`
        SELECT user_id, waiting_disconnect_token IS NOT NULL AS away
        FROM lobby_members WHERE lobby_id = ${lobbyId} ORDER BY user_id FOR UPDATE
      `;
      const target = members.find((member) => member.user_id === toUserId);
      if (!target) return 'not_member';
      if (target.away) return 'away';
      if (!members.some((member) => member.user_id === fromUserId)) return 'not_host';
      const [lobby] = await tx<Array<{ host_user_id: string; status: string; game_mode: LobbyRow['game_mode']; room_options: unknown }>>`
        SELECT host_user_id, status, game_mode, room_options FROM lobbies WHERE id = ${lobbyId} FOR UPDATE
      `;
      if (!lobby || lobby.status !== 'waiting') return 'not_waiting';
      if (lobby.host_user_id !== fromUserId) return 'not_host';
      // Last moment before the write: the page that asked stops waiting at its deadline.
      if (deadlineAt !== undefined && Date.now() > deadlineAt) return 'expired';
      const nextOptions = optionsFor?.(lobby.game_mode, lobby.room_options);
      if (nextOptions) {
        await tx`
          UPDATE lobbies SET host_user_id = ${toUserId}, room_options = ${tx.json(nextOptions as never)}, updated_at = NOW()
          WHERE id = ${lobbyId}
        `;
        await tx`UPDATE lobby_members SET is_ready = false WHERE lobby_id = ${lobbyId}`;
      } else {
        await tx`UPDATE lobbies SET host_user_id = ${toUserId}, updated_at = NOW() WHERE id = ${lobbyId}`;
      }
      return 'ok';
    }) as Promise<'ok' | 'not_member' | 'away' | 'not_host' | 'not_waiting' | 'expired'>;
  },

  /**
   * A room whose host is no longer a member gets the longest-seated member as host. Reads the host under the same
   * member→room locks a hand-over takes, so a member who was handed the room while being removed is replaced too.
   * Returns the new host, or null when the host is still seated or nobody is left.
   */
  /**
   * A room whose host is no longer seated gets the longest-seated member who is here (one inside a disconnect grace
   * only if nobody else is). `optionsFor` may return the room's options for that host (an Auction pack they can't
   * play dropped): then host, options and everyone's Ready change in this one transaction.
   */
  async electHostIfAbsent(
    lobbyId: string,
    optionsFor?: (hostUserId: string, gameMode: LobbyRow['game_mode'], roomOptions: unknown, isGuest: boolean, tx: TransactionSql) => Promise<Record<string, unknown> | undefined>
  ): Promise<string | null> {
    return sql.begin(async (transaction) => {
      const tx = transaction as unknown as typeof sql;
      const members = await tx<Array<{ user_id: string }>>`
        SELECT user_id FROM lobby_members WHERE lobby_id = ${lobbyId} ORDER BY user_id FOR UPDATE
      `;
      if (members.length === 0) return null;
      const [lobby] = await tx<Array<{ host_user_id: string | null; status: string; game_mode: LobbyRow['game_mode']; room_options: unknown }>>`
        SELECT host_user_id, status, game_mode, room_options FROM lobbies WHERE id = ${lobbyId} FOR UPDATE
      `;
      if (!lobby || members.some((member) => member.user_id === lobby.host_user_id)) return null;
      const [first] = await tx<Array<{ user_id: string; is_guest: boolean }>>`
        SELECT lm.user_id, u.is_guest FROM lobby_members lm JOIN users u ON u.id = lm.user_id
        WHERE lm.lobby_id = ${lobbyId}
        ORDER BY (lm.waiting_disconnect_token IS NOT NULL), lm.joined_at, lm.user_id
        LIMIT 1
      `;
      const next = first!.user_id;
      const nextOptions = lobby.status === 'waiting' && optionsFor ? await optionsFor(next, lobby.game_mode, lobby.room_options, first!.is_guest, transaction) : undefined;
      if (nextOptions) {
        await tx`UPDATE lobbies SET host_user_id = ${next}, room_options = ${tx.json(nextOptions as never)}, updated_at = NOW() WHERE id = ${lobbyId}`;
        await tx`UPDATE lobby_members SET is_ready = false WHERE lobby_id = ${lobbyId}`;
      } else {
        await tx`UPDATE lobbies SET host_user_id = ${next}, updated_at = NOW() WHERE id = ${lobbyId}`;
      }
      return next;
    }) as Promise<string | null>;
  },

  async deleteLobby(lobbyId: string, reason = 'empty_room'): Promise<void> {
    const rows = await sql<LobbyRow[]>`
      DELETE FROM lobbies WHERE id = ${lobbyId} RETURNING *
    `;
    for (const row of rows) recordRoomLifecycle('deleted', row, { reason });
  },

  async updateLobbySettings(
    lobbyId: string,
    settings: {
      gameMode: LobbyRow['game_mode'];
      /** Always written: switching away from a duel clears it (lobbies_duel_game_check). */
      duelGame: DuelGameId | null;
      /** Always written: switching away from a room game clears it (lobbies_room_game_check). */
      roomGame: RoomGameId | null;
      friendlyRandom: boolean;
      friendlyCategoryAId: string | null;
      friendlyCategoryBId: string | null;
    }
  ): Promise<LobbyRow | null> {
    const [row] = await sql<LobbyRow[]>`
      UPDATE lobbies
      SET
        game_mode = ${settings.gameMode},
        duel_game = ${settings.duelGame},
        -- A room's options belong to its game: another game (or mode) starts from that game's defaults.
        room_options = CASE
          WHEN room_game IS NOT DISTINCT FROM ${settings.roomGame} AND game_mode IS NOT DISTINCT FROM ${settings.gameMode}
          THEN room_options ELSE NULL END,
        room_game = ${settings.roomGame},
        friendly_random = ${settings.friendlyRandom},
        friendly_category_a_id = ${settings.friendlyCategoryAId},
        friendly_category_b_id = ${settings.friendlyCategoryBId},
        updated_at = NOW()
      WHERE id = ${lobbyId}
      RETURNING *
    `;
    return row ?? null;
  },

  async updateRankedContext(lobbyId: string, rankedContext: RankedLobbyContext | null): Promise<void> {
    await sql`
      UPDATE lobbies
      SET ranked_context = ${sql.json((rankedContext ?? null) as Json)}, updated_at = NOW()
      WHERE id = ${lobbyId}
    `;
  },

  /**
   * A public room's code is in the public list, so everyone who opened it has it. A room that turns private takes
   * `privateInviteCode` instead: the old code (and links made from it) stops working, the members stay.
   */
  async setVisibility(lobbyId: string, isPublic: boolean, privateInviteCode: string): Promise<void> {
    await sql`
      UPDATE lobbies
      SET invite_code = CASE WHEN is_public AND NOT ${isPublic}::boolean THEN ${privateInviteCode}::text ELSE invite_code END,
        is_public = ${isPublic}::boolean,
        updated_at = NOW()
      WHERE id = ${lobbyId}
    `;
  },

  async addMember(lobbyId: string, userId: string, isReady: boolean): Promise<LobbyMemberRow> {
    // Lock an existing seat before the room, matching Ready and Start. A new seat (including a
    // rematch join) must own the room row while it is still waiting before it can be inserted.
    return sql.begin(async (tx) => {
      await tx.unsafe('SELECT user_id FROM lobby_members WHERE lobby_id = $1 AND user_id = $2 FOR UPDATE', [lobbyId, userId]);
      const [room] = await tx.unsafe(
        `UPDATE lobbies SET updated_at = NOW() WHERE id = $1 AND status = 'waiting' RETURNING id`, [lobbyId]
      );
      if (!room) throw new ConflictError('Lobby is no longer waiting');
      const [member] = await tx.unsafe<LobbyMemberRow[]>(
        `INSERT INTO lobby_members (lobby_id, user_id, is_ready) VALUES ($1, $2, $3)
         ON CONFLICT (lobby_id, user_id) DO UPDATE SET is_ready = EXCLUDED.is_ready RETURNING *`,
        [lobbyId, userId, isReady]
      );
      return member;
    });
  },

  /** True only when this call deleted the membership row (false: it was already gone). */
  // Remove the host and release pending invite pairs in the same statement,
  // before closing the room (which cascades the invites) or transferring it.
  async leaveWaitingHost(lobbyId: string, userId: string) {
    const rows = await sql<Array<{ id: string | null; to_user_id: string | null }>>`
      WITH departed AS (
        DELETE FROM lobby_members WHERE lobby_id = ${lobbyId} AND user_id = ${userId}
        RETURNING lobby_id, user_id
      ), canceled AS (
        UPDATE lobby_challenge_invitations i SET status = 'canceled', updated_at = NOW()
        FROM departed d WHERE i.lobby_id = d.lobby_id AND i.from_user_id = d.user_id AND i.status = 'pending'
          -- Acceptance writes membership under the lobby lock, then settles the invitation.
          AND NOT EXISTS (
            SELECT 1 FROM lobby_members m WHERE m.lobby_id = i.lobby_id AND m.user_id = i.to_user_id
          )
        RETURNING i.id, i.to_user_id
      )
      SELECT c.id, c.to_user_id FROM departed LEFT JOIN canceled c ON TRUE
    `;
    if (rows.length) recordRoomLifecycle('member_left', { id: lobbyId }, { userId, reason: 'explicit_leave' });
    return rows.flatMap(row => row.id && row.to_user_id ? [{ id: row.id, toUserId: row.to_user_id }] : []);
  },

  async removeMember(lobbyId: string, userId: string, reason = 'member_removed'): Promise<boolean> {
    const rows = await sql<Array<{ user_id: string }>>`
      DELETE FROM lobby_members WHERE lobby_id = ${lobbyId} AND user_id = ${userId} RETURNING user_id
    `;
    if (rows.length) recordRoomLifecycle('member_left', { id: lobbyId }, { userId, reason });
    return rows.length > 0;
  },

  /**
   * Removes a member only while the room is still in the status the caller decided on (member→room lock order, like
   * Ready/start/hand-over): a start that committed first keeps the seat, whether or not the caller holds the Redis lock.
   */
  async removeMemberIfRoomStatus(lobbyId: string, userId: string, expectedStatus: string, reason = 'member_removed'): Promise<'removed' | 'kept' | 'gone'> {
    const outcome = await sql.begin(async (transaction) => {
      const tx = transaction as unknown as typeof sql;
      const member = await tx<Array<{ user_id: string }>>`
        SELECT user_id FROM lobby_members WHERE lobby_id = ${lobbyId} AND user_id = ${userId} FOR UPDATE
      `;
      if (!member.length) return 'gone' as const;
      const [lobby] = await tx<Array<{ status: string }>>`SELECT status FROM lobbies WHERE id = ${lobbyId} FOR UPDATE`;
      if (lobby && lobby.status !== expectedStatus) return 'kept' as const;
      await tx`DELETE FROM lobby_members WHERE lobby_id = ${lobbyId} AND user_id = ${userId}`;
      return 'removed' as const;
    }) as 'removed' | 'kept' | 'gone';
    if (outcome === 'removed') recordRoomLifecycle('member_left', { id: lobbyId }, { userId, reason });
    return outcome;
  },

  /**
   * The host removes another member of their waiting room. Same member→room lock order as Ready/start/hand-over: a
   * start or a hand-over that committed first refuses it.
   *
   * A guest gets a new identity just by reopening the link, so barring theirs is not enough: a private room then takes
   * `newInviteCode`. A public room keeps its code (the list shows it anyway).
   */
  async removeMemberAsHost(lobbyId: string, hostUserId: string, targetUserId: string, newInviteCode: string): Promise<'removed' | 'not_member' | 'not_host' | 'not_waiting'> {
    const outcome = await sql.begin(async (transaction) => {
      const tx = transaction as unknown as typeof sql;
      const members = await tx<Array<{ user_id: string }>>`
        SELECT user_id FROM lobby_members WHERE lobby_id = ${lobbyId} ORDER BY user_id FOR UPDATE
      `;
      const [lobby] = await tx<Array<{ host_user_id: string; status: string }>>`
        SELECT host_user_id, status FROM lobbies WHERE id = ${lobbyId} FOR UPDATE
      `;
      if (!lobby || lobby.status !== 'waiting') return 'not_waiting' as const;
      if (lobby.host_user_id !== hostUserId || targetUserId === hostUserId) return 'not_host' as const;
      if (!members.some((member) => member.user_id === targetUserId)) return 'not_member' as const;
      await tx`DELETE FROM lobby_members WHERE lobby_id = ${lobbyId} AND user_id = ${targetUserId}`;
      await tx`
        UPDATE lobbies SET invite_code = ${newInviteCode}, updated_at = NOW()
        WHERE id = ${lobbyId} AND NOT is_public AND EXISTS (SELECT 1 FROM users u WHERE u.id = ${targetUserId} AND u.is_guest)
      `;
      return 'removed' as const;
    }) as 'removed' | 'not_member' | 'not_host' | 'not_waiting';
    if (outcome === 'removed') recordRoomLifecycle('member_left', { id: lobbyId }, { userId: targetUserId, reason: 'removed_by_host' });
    return outcome;
  },

  async reserveWaitingDisconnect(
    lobbyId: string, userId: string, token: string, graceMs: number,
  ): Promise<WaitingLobbyDisconnect | null> {
    return sql.begin(async transaction => {
      const tx = transaction as unknown as typeof sql;
      const member = await tx<Array<{ user_id: string }>>`
        SELECT user_id FROM lobby_members
        WHERE lobby_id = ${lobbyId} AND user_id = ${userId} FOR UPDATE
      `;
      if (!member.length) return null;
      const [lobby] = await tx<Array<{ status: string }>>`
        SELECT status FROM lobbies WHERE id = ${lobbyId} FOR UPDATE
      `;
      if (lobby?.status !== 'waiting') return null;
      const [row] = await tx<WaitingLobbyDisconnect[]>`
        UPDATE lobby_members
        SET waiting_disconnect_token = ${token}::uuid,
            waiting_disconnect_expires_at = clock_timestamp() + ${graceMs} * interval '1 millisecond',
            is_ready = false
        WHERE lobby_id = ${lobbyId} AND user_id = ${userId}
        RETURNING waiting_disconnect_token AS token, waiting_disconnect_expires_at AS expires_at
      `;
      return row ?? null;
    }) as Promise<WaitingLobbyDisconnect | null>;
  },

  async clearWaitingDisconnect(lobbyId: string, userId: string): Promise<void> {
    const rows = await sql<Array<{ user_id: string }>>`
      UPDATE lobby_members
      SET waiting_disconnect_token = NULL, waiting_disconnect_expires_at = NULL
      WHERE lobby_id = ${lobbyId} AND user_id = ${userId}
        AND waiting_disconnect_token IS NOT NULL
      RETURNING user_id
    `;
    if (rows.length) recordRoomLifecycle('reservation_cleared', { id: lobbyId }, { userId, reason: 'member_present' });
  },

  async getWaitingDisconnect(lobbyId: string, userId: string): Promise<WaitingLobbyDisconnect | null> {
    const [row] = await sql<WaitingLobbyDisconnect[]>`
      SELECT waiting_disconnect_token AS token, waiting_disconnect_expires_at AS expires_at
      FROM lobby_members WHERE lobby_id = ${lobbyId} AND user_id = ${userId}
        AND waiting_disconnect_token IS NOT NULL
    `;
    return row ?? null;
  },

  async removeWaitingDisconnectedMember(lobbyId: string, userId: string, token: string): Promise<boolean> {
    // Same member→room lock order as Ready/options/start. A current status and token
    // are checked inside this short transaction, even if a Redis lock expired.
    return sql.begin(async transaction => {
      const tx = transaction as unknown as typeof sql;
      const member = await tx<Array<{ user_id: string }>>`
        SELECT user_id FROM lobby_members
        WHERE lobby_id = ${lobbyId} AND user_id = ${userId}
          AND waiting_disconnect_token = ${token}::uuid
          AND waiting_disconnect_expires_at <= clock_timestamp()
        FOR UPDATE
      `;
      if (!member.length) return false;
      const [lobby] = await tx<Array<{ status: string }>>`
        SELECT status FROM lobbies WHERE id = ${lobbyId} FOR UPDATE
      `;
      if (lobby?.status !== 'waiting') return false;
      const removed = await tx<Array<{ user_id: string }>>`
        DELETE FROM lobby_members WHERE lobby_id = ${lobbyId} AND user_id = ${userId}
          AND waiting_disconnect_token = ${token}::uuid
          AND waiting_disconnect_expires_at <= clock_timestamp()
        RETURNING user_id
      `;
      return removed.length === 1;
    }) as Promise<boolean>;
  },

  async deleteEmptyWaitingLobby(lobbyId: string): Promise<boolean> {
    const deleted = await sql.begin(async transaction => {
      const tx = transaction as unknown as typeof sql;
      // Re-read after locking: a friend whose FK lock made cleanup wait must be preserved.
      const [lobby] = await tx<Array<{ status: string }>>`
        SELECT status FROM lobbies WHERE id = ${lobbyId} FOR UPDATE
      `;
      if (lobby?.status !== 'waiting') return null;
      const [row] = await tx<LobbyRow[]>`
        DELETE FROM lobbies l WHERE l.id = ${lobbyId} AND l.status = 'waiting'
          AND NOT EXISTS (SELECT 1 FROM lobby_members lm WHERE lm.lobby_id = l.id)
        RETURNING l.*
      `;
      return row ?? null;
    }) as LobbyRow | null;
    // Outside the transaction: a rollback must never be recorded as a deletion.
    if (deleted) recordRoomLifecycle('deleted', deleted, { reason: 'disconnect_reservation_expired' });
    return deleted !== null;
  },

  async listDueWaitingDisconnects(limit = 25): Promise<Array<WaitingLobbyDisconnect & { lobby_id: string; user_id: string }>> {
    return sql<Array<WaitingLobbyDisconnect & { lobby_id: string; user_id: string }>>`
      SELECT lm.lobby_id, lm.user_id, lm.waiting_disconnect_token AS token,
             lm.waiting_disconnect_expires_at AS expires_at
      FROM lobby_members lm JOIN lobbies l ON l.id = lm.lobby_id
      WHERE lm.waiting_disconnect_expires_at IS NOT NULL
        AND lm.waiting_disconnect_expires_at <= clock_timestamp() AND l.status = 'waiting'
      ORDER BY lm.waiting_disconnect_expires_at LIMIT ${limit}
    `;
  },

  async hasWaitingDisconnectReservation(lobbyId: string): Promise<boolean> {
    const [row] = await sql<Array<{ reserved: boolean }>>`
      SELECT EXISTS (SELECT 1 FROM lobby_members
        WHERE lobby_id = ${lobbyId} AND waiting_disconnect_expires_at > clock_timestamp()) AS reserved
    `;
    return row?.reserved === true;
  },

  async removeMembers(lobbyId: string, userIds: string[]): Promise<void> {
    if (userIds.length === 0) return;
    await sql`
      DELETE FROM lobby_members
      WHERE lobby_id = ${lobbyId}
        AND user_id = ANY(${sql.array(userIds)}::uuid[])
    `;
  },

  async updateMemberReady(lobbyId: string, userId: string, isReady: boolean, locale: string | null = null): Promise<boolean> {
    // A real readiness change in a waiting lobby is activity; replayed or
    // same-value ready events must not keep a stale lobby alive.
    const [row] = await sql<LobbyMemberRow[]>`
      WITH before AS (
        SELECT is_ready FROM lobby_members WHERE lobby_id = ${lobbyId} AND user_id = ${userId}
      ), member AS (
        UPDATE lobby_members
        SET is_ready = ${isReady},
            locale = CASE WHEN ${isReady} THEN ${locale}::text ELSE locale END
        WHERE lobby_id = ${lobbyId} AND user_id = ${userId}
        RETURNING *
      ), touched AS (
        UPDATE lobbies SET updated_at = NOW()
        WHERE id = ${lobbyId}
          AND status = 'waiting'
          AND EXISTS (SELECT 1 FROM before WHERE before.is_ready IS DISTINCT FROM ${isReady})
      )
      SELECT * FROM member
    `;
    return row !== undefined;
  },

  async listMembersWithUser(lobbyId: string): Promise<LobbyMemberWithUser[]> {
    return memberRows(lobbyId);
  },

  async countMembers(lobbyId: string): Promise<number> {
    const [row] = await sql<{ count: number }[]>`
      SELECT COUNT(*)::int as count FROM lobby_members WHERE lobby_id = ${lobbyId}
    `;
    return row?.count ?? 0;
  },

  async countReadyMembers(lobbyId: string): Promise<number> {
    const [row] = await sql<{ count: number }[]>`
      SELECT COUNT(*)::int as count FROM lobby_members
      WHERE lobby_id = ${lobbyId} AND is_ready = true AND waiting_disconnect_token IS NULL
    `;
    return row?.count ?? 0;
  },

  /** The host's choices for the room game; only a waiting room-game room of that game takes them. */
  /**
   * Stores a waiting room's game options and un-readies everyone, atomically: nobody stays ready for settings they did
   * not see. Members are locked first and the room second, the order a Ready (member, then the room's activity stamp)
   * and a start (members, then the room) take, so the three cannot deadlock. False when the room is no longer a waiting
   * room of that game.
   */
  async setRoomOptions(lobbyId: string, roomGame: RoomGameId, options: Record<string, unknown> | null): Promise<boolean> {
    return sql.begin(async (transaction) => {
      const tx = transaction as unknown as typeof sql;
      await tx`SELECT user_id FROM lobby_members WHERE lobby_id = ${lobbyId} ORDER BY user_id FOR UPDATE`;
      const changed = await tx<Array<{ id: string }>>`
        UPDATE lobbies SET room_options = ${options === null ? null : tx.json(options as never)}, updated_at = NOW()
        WHERE id = ${lobbyId} AND status = 'waiting' AND game_mode = 'room_game' AND room_game = ${roomGame}
        RETURNING id
      `;
      if (changed.length !== 1) return false;
      await tx`UPDATE lobby_members SET is_ready = false WHERE lobby_id = ${lobbyId}`;
      return true;
    }) as Promise<boolean>;
  },

  /** The same for a Tic Tac Toe room, whose options are its rules (rounds, turn time, answers, difficulty). */
  /** `expected`: written only while that member still hosts (and the options are still `previous`, when given). */
  async setFootballGridOptions(
    lobbyId: string,
    options: Record<string, unknown> | null,
    gameMode: 'football_grid' | 'auction' = 'football_grid',
    expected?: { hostId: string; previous?: Record<string, unknown> | null }
  ): Promise<boolean> {
    return sql.begin(async (transaction) => {
      const tx = transaction as unknown as typeof sql;
      await tx`SELECT user_id FROM lobby_members WHERE lobby_id = ${lobbyId} ORDER BY user_id FOR UPDATE`;
      const previous = expected?.previous;
      const changed = await tx<Array<{ id: string }>>`
        UPDATE lobbies SET room_options = ${options === null ? null : tx.json(options as never)}, updated_at = NOW()
        WHERE id = ${lobbyId} AND status = 'waiting' AND game_mode = ${gameMode}
          ${expected ? tx`AND host_user_id = ${expected.hostId}` : tx``}
          ${previous === undefined ? tx`` : previous === null ? tx`AND room_options IS NULL` : tx`AND room_options = ${tx.json(previous as never)}::jsonb`}
        RETURNING id
      `;
      if (changed.length !== 1) return false;
      await tx`UPDATE lobby_members SET is_ready = false WHERE lobby_id = ${lobbyId}`;
      return true;
    }) as Promise<boolean>;
  },

  async setAllReady(lobbyId: string, isReady: boolean): Promise<number> {
    const rows = await sql<{ updated: number }[]>`
      UPDATE lobby_members
      SET is_ready = ${isReady}
      WHERE lobby_id = ${lobbyId}
      RETURNING 1 as updated
    `;
    return rows.length;
  },

  /**
   * Live duels of the given rooms (a duel room is 'active' exactly while one of these exists).
   * Lives here, not in the duel module, because the session guard and connect hydration ask it
   * about lobbies.
   */
  async listLiveRoomsForLobbies(lobbyIds: string[]): Promise<Array<{ lobby_id: string; match_id: string; game: RoomGameId }>> {
    if (lobbyIds.length === 0) return [];
    return sql<Array<{ lobby_id: string; match_id: string; game: RoomGameId }>>`
      SELECT lobby_id, id AS match_id, game FROM room_matches
      WHERE lobby_id = ANY(${sql.array([...new Set(lobbyIds)])}::uuid[]) AND status IN ('ready', 'active')
    `;
  },

  async listLiveDuelsForLobbies(lobbyIds: string[]): Promise<Array<{ lobby_id: string; match_id: string; game: DuelGameId }>> {
    if (lobbyIds.length === 0) return [];
    return sql<Array<{ lobby_id: string; match_id: string; game: DuelGameId }>>`
      SELECT lobby_id, id AS match_id, game
      FROM duel_matches
      WHERE lobby_id = ANY(${sql.array([...new Set(lobbyIds)])}::uuid[])
        AND status IN ('ready', 'countdown', 'active', 'paused')
    `;
  },

  async listPublicLobbies(params: {
    limit: number;
    joinableOnly: boolean;
    /** Room games the page cannot draw: their rooms are left out before the limit. */
    hideRoomGames?: readonly string[];
  }): Promise<Array<{
    lobby_id: string;
    invite_code: string;
    display_name: string;
    game_mode: LobbyRow['game_mode'];
    duel_game: LobbyRow['duel_game'];
    room_game: LobbyRow['room_game'];
    is_public: boolean;
    created_at: string;
    host_user_id: string;
    host_nickname: string | null;
    host_avatar_url: string | null;
    host_avatar_customization: unknown;
    participant_avatars: unknown[];
    member_count: number;
  }>> {
    return sql<Array<{
      lobby_id: string;
      invite_code: string;
      display_name: string;
      game_mode: LobbyRow['game_mode'];
      duel_game: LobbyRow['duel_game'];
      room_game: LobbyRow['room_game'];
      is_public: boolean;
      created_at: string;
      host_user_id: string;
      host_nickname: string | null;
      host_avatar_url: string | null;
      host_avatar_customization: unknown;
      participant_avatars: unknown[];
      member_count: number;
    }>>`
      SELECT
        l.id as lobby_id,
        l.invite_code,
        l.display_name,
        l.game_mode,
        l.duel_game,
        l.room_game,
        l.is_public,
        l.created_at,
        l.host_user_id,
        u.nickname as host_nickname,
        u.avatar_url as host_avatar_url,
        u.avatar_customization as host_avatar_customization,
        -- The host already has a dedicated portrait. Read the remaining seats
        -- in join order, without exposing other players' IDs or account data.
        to_jsonb(ARRAY(
          SELECT CASE WHEN p.is_deleted OR p.deleted_at IS NOT NULL OR p.pending_deletion_at IS NOT NULL
                      THEN NULL ELSE p.avatar_customization END
          FROM lobby_members seat
          JOIN users p ON p.id = seat.user_id
          WHERE seat.lobby_id = l.id AND seat.user_id <> l.host_user_id
          ORDER BY seat.joined_at, seat.user_id
          LIMIT 9
        )) AS participant_avatars,
        COUNT(lm.user_id)::int as member_count
      FROM lobbies l
      JOIN users u ON u.id = l.host_user_id
      LEFT JOIN lobby_members lm ON lm.lobby_id = l.id
      WHERE l.status = 'waiting'
        AND l.mode = 'friendly'
        AND l.is_public = true
        AND u.is_deleted = false
        AND u.deleted_at IS NULL
        AND u.pending_deletion_at IS NULL
        AND (l.room_game IS NULL OR l.room_game <> ALL(${sql.array([...(params.hideRoomGames ?? [])])}::text[]))
      GROUP BY l.id, u.nickname, u.avatar_url, u.avatar_customization
      HAVING (
        ${params.joinableOnly}::boolean = false
        OR COUNT(lm.user_id) < LEAST(
          COALESCE((${sql.json(lobbyCapacityByMode())}::jsonb ->> l.game_mode)::int, ${FRIENDLY_LOBBY_MAX_MEMBERS}),
          -- A room game with its own seat cap (Football Horserace: 4).
          -- Only a room-game room has one: any other room is as big as its mode (a ten-seat auction table).
          CASE WHEN l.room_game IS NULL THEN 2147483647
            ELSE COALESCE((${sql.json({ ...ROOM_GAME_MAX_SEATS })}::jsonb ->> l.room_game)::int, ${FRIENDLY_LOBBY_MAX_MEMBERS}) END
        )
      )
      ORDER BY l.created_at DESC
      LIMIT ${params.limit}
    `;
  },

  async insertLobbyCategories(lobbyId: string, categories: Array<{ slot: number; categoryId: string }>): Promise<LobbyCategoryRow[]> {
    if (categories.length === 0) return [];

    const rows = categories.map((c) => [lobbyId, c.slot, c.categoryId]);

    const inserted = await sql<LobbyCategoryRow[]>`
      INSERT INTO lobby_categories (lobby_id, slot, category_id)
      VALUES ${sql(rows)}
      RETURNING *
    `;

    return inserted;
  },

  async listAllValidCategories(
    minQuestions: number,
    pool: FriendlyCategoryPool = 'mcq'
  ): Promise<PoolCategoryRow[]> {
    // Friendly pools = NON-featured categories only. Party quiz needs MCQ
    // depth; possession additionally needs the two special slots in every
    // half. Counts-only (no payloads join / JSONB validation) — see
    // sql-fragments.ts for the rationale and staging identity verification.
    const coverage = friendlyCategoryCoverageSql(minQuestions, pool);
    return sql<PoolCategoryRow[]>`
      SELECT c.id, c.name, c.icon, c.image_url, c.market, c.market_only
      FROM categories c
      JOIN questions q ON q.category_id = c.id
      WHERE c.is_active = true
        ${MATCHMAKING_CATEGORY_EXCLUSIONS}
        AND NOT EXISTS (SELECT 1 FROM featured_categories fc WHERE fc.category_id = c.id)
        AND q.status = 'published'
        AND q.visibility = 'public'
        AND q.ranked_eligible = true
        ${coverage.questionTypeFilter}
      GROUP BY c.id, c.name, c.icon, c.image_url, c.market, c.market_only
      ${coverage.having}
    `;
  },

  async listAllRankedEligibleCategories(): Promise<PoolCategoryRow[]> {
    // Ranked draft pool = NON-featured categories. Featured held the World Cup
    // event content; with the event over, ranked draws from everything else
    // until the featured list is repurposed.
    return sql<PoolCategoryRow[]>`
      SELECT c.id, c.name, c.icon, c.image_url, c.market, c.market_only
      FROM categories c
      JOIN questions q ON q.category_id = c.id
      WHERE c.is_active = true
        ${MATCHMAKING_CATEGORY_EXCLUSIONS}
        AND NOT EXISTS (SELECT 1 FROM featured_categories fc WHERE fc.category_id = c.id)
        AND q.status = 'published'
        AND q.visibility = 'public'
        AND q.ranked_eligible = true
        AND q.type IN ('mcq_single', 'put_in_order', 'clue_chain')
      GROUP BY c.id, c.name, c.icon, c.image_url, c.market, c.market_only
      ${RANKED_ELIGIBILITY_HAVING_COUNTS}
    `;
  },

  async selectRandomActiveCategories(
    minQuestions: number,
    limit: number
  ): Promise<Array<{ id: string; name: Record<string, string>; icon: string | null; image_url: string | null }>> {
    return sql<{ id: string; name: Record<string, string>; icon: string | null; image_url: string | null }[]>`
      SELECT c.id, c.name, c.icon, c.image_url
      FROM categories c
      JOIN questions q ON q.category_id = c.id
      WHERE c.is_active = true
        ${MATCHMAKING_CATEGORY_EXCLUSIONS}
        AND c.market_only = false
        AND NOT EXISTS (SELECT 1 FROM featured_categories fc WHERE fc.category_id = c.id)
        AND q.status = 'published'
        AND q.visibility = 'public'
        AND q.ranked_eligible = true
        AND q.type = 'mcq_single'
      GROUP BY c.id, c.name, c.icon, c.image_url
      HAVING COUNT(*) >= ${minQuestions}
      ORDER BY RANDOM()
      LIMIT ${limit}
    `;
  },

  async selectRandomActiveCategoriesExcluding(
    minQuestions: number,
    limit: number,
    excludeCategoryIds: string[]
  ): Promise<Array<{ id: string; name: Record<string, string>; icon: string | null; image_url: string | null }>> {
    const exclusionClause = excludeCategoryIds.length > 0
      ? sql`AND c.id <> ALL(${sql.array(excludeCategoryIds)}::uuid[])`
      : sql``;

    return sql<{ id: string; name: Record<string, string>; icon: string | null; image_url: string | null }[]>`
      SELECT c.id, c.name, c.icon, c.image_url
      FROM categories c
      JOIN questions q ON q.category_id = c.id
      WHERE c.is_active = true
        ${MATCHMAKING_CATEGORY_EXCLUSIONS}
        AND c.market_only = false
        AND NOT EXISTS (SELECT 1 FROM featured_categories fc WHERE fc.category_id = c.id)
        ${exclusionClause}
        AND q.status = 'published'
        AND q.visibility = 'public'
        AND q.ranked_eligible = true
        AND q.type = 'mcq_single'
      GROUP BY c.id, c.name, c.icon, c.image_url
      HAVING COUNT(*) >= ${minQuestions}
      ORDER BY RANDOM()
      LIMIT ${limit}
    `;
  },

  async listValidCategoryIds(
    categoryIds: string[],
    minQuestions: number,
    pool: FriendlyCategoryPool = 'mcq'
  ): Promise<string[]> {
    if (categoryIds.length === 0) return [];

    const coverage = friendlyCategoryCoverageSql(minQuestions, pool);

    const rows = await sql<{ id: string }[]>`
      SELECT c.id
      FROM categories c
      JOIN questions q ON q.category_id = c.id
      WHERE c.id = ANY(${sql.array(categoryIds)}::uuid[])
        AND c.is_active = true
        ${MATCHMAKING_CATEGORY_EXCLUSIONS}
        AND NOT EXISTS (SELECT 1 FROM featured_categories fc WHERE fc.category_id = c.id)
        AND q.status = 'published'
        AND q.visibility = 'public'
        AND q.ranked_eligible = true
        ${coverage.questionTypeFilter}
      GROUP BY c.id
      ${coverage.having}
    `;

    return rows.map((row) => row.id);
  },

  async listCategoryIdsWithMinPlainMcqCount(
    categoryIds: string[],
    minCount: number,
    matchId: string
  ): Promise<string[]> {
    if (categoryIds.length === 0) return [];

    // Mirrors the runtime plain-MCQ picker (match-questions.repo) exactly:
    // active category, valid payload, no image MCQs, and none already used by
    // this match — a looser count here would pass categories the picker can
    // still run dry on mid-shootout.
    const validPayload = VALID_PAYLOAD_CONDITIONS_NP_RAW.replace(/^\s*AND\s*/u, '');
    const imageMcq = MCQ_HAS_IMAGE_CONDITIONS_NP_RAW.replace(/^\s*AND\s*/u, '');
    const rows = await sql.unsafe<{ id: string }[]>(
      `
      SELECT q.category_id AS id
      FROM questions q
      JOIN categories c ON c.id = q.category_id
      JOIN question_payloads qp ON qp.question_id = q.id
      ${NORMALIZED_MCQ_PAYLOAD_LATERAL_RAW}
      WHERE q.category_id = ANY($1::uuid[])
        AND c.is_active = true
        AND q.status = 'published'
        AND q.visibility = 'public'
        AND q.ranked_eligible = true
        AND q.type = 'mcq_single'
        AND (${validPayload})
        AND NOT (${imageMcq})
        AND NOT EXISTS (
          SELECT 1
          FROM match_questions mq
          WHERE mq.match_id = $2
            AND mq.question_id = q.id
        )
      GROUP BY q.category_id
      HAVING COUNT(*) >= $3
      `,
      [categoryIds, matchId, minCount]
    );

    return rows.map((row) => row.id);
  },

  async listRankedEligibleCategoryIds(categoryIds: string[]): Promise<string[]> {
    if (categoryIds.length === 0) return [];

    const rows = await sql<{ id: string }[]>`
      SELECT c.id
      FROM categories c
      JOIN questions q ON q.category_id = c.id
      WHERE c.id = ANY(${sql.array(categoryIds)}::uuid[])
        AND c.is_active = true
        ${MATCHMAKING_CATEGORY_EXCLUSIONS}
        AND NOT EXISTS (SELECT 1 FROM featured_categories fc WHERE fc.category_id = c.id)
        AND q.status = 'published'
        AND q.visibility = 'public'
        AND q.ranked_eligible = true
        AND q.type IN ('mcq_single', 'put_in_order', 'clue_chain')
      GROUP BY c.id
      ${RANKED_ELIGIBILITY_HAVING_COUNTS}
    `;

    return rows.map((row) => row.id);
  },

  async clearLobbyCategories(lobbyId: string): Promise<void> {
    await sql`
      DELETE FROM lobby_categories WHERE lobby_id = ${lobbyId}
    `;
  },

  async clearLobbyCategoryBans(lobbyId: string): Promise<void> {
    await sql`
      DELETE FROM lobby_category_bans WHERE lobby_id = ${lobbyId}
    `;
  },

  async listLobbyCategoriesWithDetails(lobbyId: string): Promise<LobbyCategoryWithDetails[]> {
    return sql<LobbyCategoryWithDetails[]>`
      SELECT lc.category_id, lc.slot, c.name, c.icon, c.image_url
      FROM lobby_categories lc
      JOIN categories c ON c.id = lc.category_id
      WHERE lc.lobby_id = ${lobbyId}
      ORDER BY lc.slot ASC
    `;
  },

  async listLobbyCategoryBans(lobbyId: string): Promise<LobbyCategoryBanRow[]> {
    return sql<LobbyCategoryBanRow[]>`
      SELECT * FROM lobby_category_bans WHERE lobby_id = ${lobbyId}
      ORDER BY banned_at ASC
    `;
  },

  // Idempotent against BOTH unique constraints on lobby_category_bans:
  //   - PK (lobby_id, user_id): the same user (re)bans → return their row.
  //   - UNIQUE (lobby_id, category_id): the category is already banned (by this
  //     user OR the opponent / a racing auto-ban) → return the existing row.
  // Either way the desired post-state — "this category is banned in this lobby"
  // — already holds, so we return the existing ban instead of throwing. The
  // returned row's `user_id` lets a caller that cares (the manual ban handler)
  // still detect a FOREIGN ban (user_id !== the actor) and prompt for another
  // pick. Throwing on the category collision used to dead-end the auto-ban /
  // AI-ban / recovery paths and wedge drafts on "preparing match"; making the
  // write idempotent removes that whole class of race.
  async insertLobbyCategoryBan(lobbyId: string, userId: string, categoryId: string): Promise<LobbyCategoryBanRow> {
    const [row] = await sql<LobbyCategoryBanRow[]>`
      INSERT INTO lobby_category_bans (lobby_id, user_id, category_id)
      VALUES (${lobbyId}, ${userId}, ${categoryId})
      ON CONFLICT (lobby_id, user_id) DO NOTHING
      RETURNING *
    `;
    if (row) return row;
    // PK conflict → this user already has a ban row; return it.
    const [existing] = await sql<LobbyCategoryBanRow[]>`
      SELECT * FROM lobby_category_bans
      WHERE lobby_id = ${lobbyId} AND user_id = ${userId}
      LIMIT 1
    `;
    if (existing) return existing;
    // No PK conflict and no row → the insert hit the (lobby_id, category_id)
    // UNIQUE constraint: a different user (or a racing auto-ban) already banned
    // this category. The category IS banned, which is the desired outcome —
    // return that existing ban rather than throwing and wedging the draft.
    const [foreign] = await sql<LobbyCategoryBanRow[]>`
      SELECT * FROM lobby_category_bans
      WHERE lobby_id = ${lobbyId} AND category_id = ${categoryId}
      LIMIT 1
    `;
    if (foreign) return foreign;
    // Neither lookup found a row — a transient state (e.g. the conflicting row
    // was deleted between INSERT and SELECT). Surface it so the caller's
    // recovery (auto-ban) can re-evaluate from a fresh read.
    throw new Error(`lobby_category_bans: failed to record ban for category ${categoryId} in lobby ${lobbyId}`);
  },
};
