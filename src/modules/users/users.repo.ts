import { guestTokenHash, linkGuestInTx } from '../guest/guest-journey.repo.js';
import { sql, type TransactionSql } from '../../db/index.js';
import type { Json, User } from '../../db/types.js';
import type { AvatarCustomization } from './avatar-customization.js';
import { parseClientPlatform, type ClientPlatform } from '../../core/client-platform.js';

/** Free nickname changes before the cooldown applies. */
export const NICKNAME_FREE_CHANGES = 2;
/** Rolling cooldown between changes once the free allowance is spent. */
export const NICKNAME_COOLDOWN_DAYS = 30;
/** How long a vacated nickname stays reserved against other users. */
export const NICKNAME_RESERVATION_DAYS = 30;

export type NicknameChangeSource = 'user' | 'signup' | 'admin' | 'system';

export interface NicknameHistoryEntry {
  nickname: string;
  changedAt: string;
}

export interface NicknameQuota {
  /** Counted changes already spent. */
  countedChanges: number;
  /** When the cooldown lifts, or null when a change is available now. */
  nextChangeAt: string | null;
}

export type AiKind = 'ephemeral' | 'persistent' | 'auction' | 'staged';

/** Postgres unique_violation on either nickname index (claimable / real). */
function isNicknameUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; constraint_name?: string; constraint?: string } | null;
  const constraint = e?.constraint_name ?? e?.constraint ?? '';
  return e?.code === '23505' && /nickname/.test(constraint);
}

export interface CreateUserData {
  signupPlatform?: ClientPlatform;
  email?: string | null;
  phoneNumber?: string | null;
  phoneVerifiedAt?: string | null;
  nickname?: string | null;
  country?: string | null;
  avatarUrl?: string | null;
  avatarCustomization?: AvatarCustomization | null;
  isAi?: boolean;
  aiKind?: AiKind;
}

export interface CreateIdentityData {
  provider: string;
  subject: string;
  email?: string | null;
}

export interface UpdateUserData {
  /** Guard a background phone sync against a concurrent explicit link. */
  expectedPhoneNumber?: string | null;
  nickname?: string | null;
  country?: string | null;
  phoneNumber?: string | null;
  phoneVerifiedAt?: string | null;
  avatarUrl?: string | null;
  avatarCustomization?: AvatarCustomization | null;
  favoriteClub?: string | null;
  preferredLanguage?: string | null;
  onboardingComplete?: boolean;
  /**
   * Profile edits: a switch to a different club (or country) lands only while
   * its 30-day lock is open, and stamps club_changed_at / country_changed_at.
   * Decided against the locked row, so a stale request cannot slip through.
   */
  enforceAffiliationLock?: boolean;
  /**
   * An avatar save with no frame keeps a stored frame other than a Weekend League one: those (store and season frames)
   * are set by the profile loadout, and a client that can't express them must not drop them.
   */
  keepStoredFrame?: boolean;
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

export function isUserAccountInactive(user: Pick<User, 'is_deleted' | 'deleted_at' | 'pending_deletion_at'>): boolean {
  return Boolean(user.is_deleted || user.deleted_at || user.pending_deletion_at);
}

export function isUserBanned(user: Pick<User, 'is_banned'>): boolean {
  return Boolean(user.is_banned);
}

/**
 * A partner player's users.nickname is an internal handle kept out of the members' name space; everywhere a name is
 * shown (lobby, draft, match, results) they appear under the name their partner sent us.
 */
async function withPartnerNames(db: Pick<TransactionSql, 'unsafe'>, users: User[]): Promise<User[]> {
  const partnerIds = users.filter((user) => user.partner_slug != null).map((user) => user.id);
  if (partnerIds.length === 0) return users;
  const rows = await db.unsafe<{ user_id: string; display_name: string }[]>(
    'SELECT user_id, display_name FROM partner_players WHERE user_id = ANY($1::uuid[]) AND display_name IS NOT NULL',
    [partnerIds],
  );
  const names = new Map(rows.map((row) => [row.user_id, row.display_name]));
  return users.map((user) => (names.has(user.id) ? { ...user, nickname: names.get(user.id)! } : user));
}

export const usersRepo = {
  async ensureFixedUser(data: {
    id: string;
    nickname: string;
    avatarUrl?: string | null;
    avatarCustomization?: AvatarCustomization | null;
  }): Promise<User> {
    const [user] = await sql<User[]>`
      INSERT INTO users (id, email, nickname, country, avatar_url, avatar_customization, onboarding_complete, is_ai)
      VALUES (${data.id}, null, ${data.nickname}, null, ${data.avatarUrl ?? null}, ${sql.json((data.avatarCustomization ?? null) as Json)}, false, false)
      ON CONFLICT (id)
      DO UPDATE SET
        nickname = EXCLUDED.nickname,
        avatar_url = EXCLUDED.avatar_url,
        avatar_customization = EXCLUDED.avatar_customization,
        updated_at = NOW()
      RETURNING *
    `;
    return user;
  },

  /**
   * Case-insensitive nickname existence check among name-holding users: active
   * real users plus persistent and staged roster bots (whose names must block
   * signups — a human registering a roster bot's exact name would out the bot,
   * and a staged bot's would block its activation). Backed by
   * the partial unique index `uq_users_lower_nickname_reserved`, so this is an
   * O(log n) index lookup even at high user counts.
   */
  async isNicknameTaken(
    nickname: string,
    excludeUserId?: string,
    tx?: TransactionSql
  ): Promise<boolean> {
    const trimmed = nickname.trim();
    if (trimmed.length === 0) return false;
    const db = (tx as unknown as typeof sql) ?? sql;
    const rows = await db<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM users
        WHERE lower(nickname) = lower(${trimmed})
          AND (is_ai = false OR ai_kind IN ('persistent', 'staged'))
          AND is_deleted = false
          AND deleted_at IS NULL
          AND pending_deletion_at IS NULL
          ${excludeUserId ? sql`AND id <> ${excludeUserId}` : sql``}
        LIMIT 1
      ) AS exists
    `;
    return rows[0]?.exists ?? false;
  },

  /**
   * Resolve a nickname to its owner among CLAIMABLE users — the same
   * population the unique lower(nickname) index covers (real users and
   * persistent roster bots, not deleted), so at most one row can match.
   */
  async findClaimableByNickname(nickname: string): Promise<{ id: string; nickname: string } | null> {
    const trimmed = nickname.trim();
    if (trimmed.length === 0) return null;
    const rows = await sql<Array<{ id: string; nickname: string }>>`
      SELECT id, nickname FROM users
      WHERE lower(nickname) = lower(${trimmed})
        AND (is_ai = false OR ai_kind = 'persistent')
        AND is_guest = false
        AND partner_slug IS NULL
        AND role <> 'partner_staff'
        AND is_deleted = false
        AND deleted_at IS NULL
        AND pending_deletion_at IS NULL
        AND nickname IS NOT NULL
        AND length(nickname) > 0
      LIMIT 1
    `;
    return rows[0] ?? null;
  },

  /**
   * Freed-name reservation: a nickname another user vacated within
   * NICKNAME_RESERVATION_DAYS is not immediately claimable.
   *
   * Publishing rename history makes vacated names discoverable, so without this
   * an attacker could watch a well-known player rename, grab the old name, and
   * have the victim's own profile read "previously known as <attacker>".
   *
   * Scoped to OTHER users: the original holder can always reclaim their own
   * former name (A held Foo -> B took and vacated Foo -> A may take Foo back).
   */
  async isNicknameReserved(
    nickname: string,
    requesterUserId: string,
    tx?: TransactionSql
  ): Promise<boolean> {
    const trimmed = nickname.trim();
    if (trimmed.length === 0) return false;
    const db = (tx as unknown as typeof sql) ?? sql;
    const rows = await db<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM nickname_history AS other
        WHERE lower(other.old_nickname) = lower(${trimmed})
          AND other.user_id <> ${requesterUserId}
          AND other.changed_at > now() - (${NICKNAME_RESERVATION_DAYS}::int * INTERVAL '1 day')
          -- A name the requester themselves once held is always reclaimable,
          -- even if someone else has since used and vacated it
          -- (A holds Foo -> B takes and vacates Foo -> A may take Foo back).
          AND NOT EXISTS (
            SELECT 1 FROM nickname_history AS mine
            WHERE mine.user_id = ${requesterUserId}
              AND lower(mine.old_nickname) = lower(${trimmed})
          )
        LIMIT 1
      ) AS exists
    `;
    return rows[0]?.exists ?? false;
  },

  /**
   * Batch lookup: returns the subset of input nicknames already taken by
   * active name-holding users — real users (non-seed) plus persistent and
   * staged roster bots, lowercased. Seed leaderboard users must not block ranked AI nickname
   * selection, but roster bots must: an ephemeral opponent spawning with a
   * roster bot's exact name would show two identical players. Uses the partial
   * index on lower(nickname) — single query, O((k + matches) log n).
   */
  async findTakenLowerNicknames(nicknames: string[]): Promise<Set<string>> {
    if (nicknames.length === 0) return new Set();
    const lowered = nicknames.map((name) => name.toLowerCase());
    const rows = await sql<{ lower_nickname: string }[]>`
      SELECT lower(nickname) AS lower_nickname FROM users
      WHERE lower(nickname) = ANY(${lowered}::text[])
        AND (is_ai = false OR ai_kind IN ('persistent', 'staged'))
        AND is_seed = false
        AND is_deleted = false
        AND deleted_at IS NULL
        AND pending_deletion_at IS NULL
    `;
    return new Set(rows.map((row) => row.lower_nickname));
  },

  async create(data: CreateUserData): Promise<User> {
    const phoneNumber = normalizeOptionalText(data.phoneNumber);
    const isAi = data.isAi ?? false;
    const aiKind = isAi ? data.aiKind ?? 'ephemeral' : null;
    const [user] = await sql<User[]>`
      INSERT INTO users (id, email, phone_number, phone_verified_at, nickname, country, avatar_url, avatar_customization, onboarding_complete, is_ai, ai_kind)
      VALUES (gen_random_uuid(), ${data.email ?? null}, ${phoneNumber}, ${phoneNumber ? data.phoneVerifiedAt ?? null : null}, ${data.nickname ?? null}, ${data.country ?? null}, ${data.avatarUrl ?? null}, ${sql.json((data.avatarCustomization ?? null) as Json)}, false, ${isAi}, ${aiKind})
      RETURNING *
    `;
    return user;
  },

  /** A concurrent visit or a retired identity must never replace the first country. */
  async fillGuestCountry(userId: string, subject: string, country: string): Promise<boolean> {
    const rows = await sql`
      UPDATE users u SET country = ${country}, updated_at = now()
       WHERE u.id = ${userId} AND u.is_guest AND u.country IS NULL
         AND NOT u.is_deleted AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL
         AND EXISTS (SELECT 1 FROM user_identities i
                      WHERE i.user_id = u.id AND i.provider = 'guest' AND i.subject = ${subject})
       RETURNING u.id`;
    return rows.length === 1;
  },

  /**
   * Guest (account-less friend-room player): ONE insert with is_guest=true and
   * ZERO coins/tickets — the column defaults would hand out the 500-coin / 5-ticket
   * starter pack. Same provider/subject advisory lock + identity recheck as
   * createWithIdentity, so two replicas provisioning the same token agree.
   * Nickname candidates are tried in order behind a SAVEPOINT: a unique
   * violation on the claimable-nickname index moves to the next candidate
   * (guests share the member namespace).
   */
  async createGuestWithIdentity(
    userData: { nicknameCandidates: string[]; country?: string | null; avatarCustomization?: AvatarCustomization | null },
    identityData: CreateIdentityData
  ): Promise<{ user: User; created: boolean }> {
    return sql.begin(async (tx) => {
      await tx.unsafe(
        `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
        [`user_identity:${identityData.provider}`, identityData.subject]
      );
      const existing = await tx.unsafe<{ user_data: User }[]>(
        `SELECT row_to_json(u.*) as user_data
         FROM user_identities ui
         JOIN users u ON u.id = ui.user_id
         WHERE ui.provider = $1 AND ui.subject = $2
         LIMIT 1`,
        [identityData.provider, identityData.subject]
      );
      if (existing[0]?.user_data) {
        return { user: existing[0].user_data, created: false };
      }
      const avatarCustomizationJson = (userData.avatarCustomization ?? null) as Json;
      let user: User | null = null;
      for (const nickname of userData.nicknameCandidates) {
        // tx.savepoint: postgres.js rolls back to the savepoint itself on failure;
        // a manual ROLLBACK TO SAVEPOINT would still poison the outer begin().
        try {
          user = await tx.savepoint(async (sp) => {
            const rows = await sp.unsafe<User[]>(
              `INSERT INTO users (id, email, nickname, country, avatar_customization, onboarding_complete, is_ai, is_guest, coins, tickets)
               VALUES (gen_random_uuid(), NULL, $1, $2, $3::jsonb, true, false, true, 0, 0)
               RETURNING *`,
              [nickname, userData.country ?? null, avatarCustomizationJson]
            );
            return rows[0];
          });
          break;
        } catch (error) {
          if (!isNicknameUniqueViolation(error)) throw error;
        }
      }
      if (!user) {
        throw new Error('Could not allocate a guest nickname');
      }
      await tx.unsafe(
        `INSERT INTO user_identities (id, user_id, provider, subject, email)
         VALUES (gen_random_uuid(), $1, $2, $3, NULL)`,
        [user.id, identityData.provider, identityData.subject]
      );
      return { user, created: true };
    });
  },

  /**
   * Create user with identity in a single transaction.
   * Prevents orphaned users if identity creation fails.
   */
  async createWithIdentity(
    userData: CreateUserData,
    identityData: CreateIdentityData,
    guestToken?: string,
  ): Promise<{ user: User; created: boolean }> {
    return sql.begin(async (tx) => {
      await tx.unsafe(
        `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
        [`user_identity:${identityData.provider}`, identityData.subject]
      );

      const existingBeforeCreate = await tx.unsafe<{ user_data: User }[]>(
        `SELECT row_to_json(u.*) as user_data
         FROM user_identities ui
         JOIN users u ON u.id = ui.user_id
         WHERE ui.provider = $1 AND ui.subject = $2
         LIMIT 1`,
        [identityData.provider, identityData.subject]
      );

      if (existingBeforeCreate[0]?.user_data) {
        return { user: existingBeforeCreate[0].user_data, created: false };
      }

      // Pass the OBJECT, not JSON.stringify(...): pre-stringifying double-encodes
      // it into a jsonb STRING scalar for the $7::jsonb param (see matches.repo).
      const avatarCustomizationJson = (userData.avatarCustomization ?? null) as Json;
      const phoneNumber = normalizeOptionalText(userData.phoneNumber);
      const insertUser = (q: typeof tx, nickname: string | null) => q.unsafe<User[]>(
        `INSERT INTO users (id, email, phone_number, phone_verified_at, nickname, country, avatar_url, avatar_customization, onboarding_complete, is_ai)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7::jsonb, false, false)
         RETURNING *`,
        [
          userData.email ?? null,
          phoneNumber,
          phoneNumber ? userData.phoneVerifiedAt ?? null : null,
          nickname,
          userData.country ?? null,
          userData.avatarUrl ?? null,
          avatarCustomizationJson,
        ]
      );
      // The provider's display name is only a suggestion: when another account already holds it as its nickname, the
      // account is created without one (onboarding asks for it) instead of failing the sign-in. In a savepoint, so the
      // refused insert does not poison the transaction.
      let result: User[];
      try {
        result = userData.nickname ? await tx.savepoint((sp) => insertUser(sp as unknown as typeof tx, userData.nickname ?? null)) : await insertUser(tx, null);
      } catch (error) {
        if (!userData.nickname || !isNicknameUniqueViolation(error)) throw error;
        userData = { ...userData, nickname: null };
        result = await insertUser(tx, null);
      }
      const user = result[0];

      // An OAuth provider's identity.name is the user's real name, not a handle
      // they chose. Mark it here, in the same transaction as the account, so it
      // can never later be published as a "previously known as" entry. A
      // best-effort write after the fact would leave accounts permanently
      // unprotected whenever it failed.
      if (userData.nickname) {
        await tx.unsafe(
          `INSERT INTO nickname_history
             (user_id, old_nickname, new_nickname, changed_by, counted, identity_derived)
           VALUES ($1, NULL, $2, 'signup', false, true)`,
          [user.id, userData.nickname]
        );
      }

      const identityResult = await tx.unsafe<{ user_id: string }[]>(
        `INSERT INTO user_identities (id, user_id, provider, subject, email)
         VALUES (gen_random_uuid(), $1, $2, $3, $4)
         ON CONFLICT (provider, subject) DO NOTHING
         RETURNING user_id`,
        [user.id, identityData.provider, identityData.subject, identityData.email ?? null]
      );

      if (identityResult.length > 0) {
        // Immutable signup source, committed with the winning user insert.
        // Existing identities and retries never overwrite it. Missing legacy
        // client declarations stay unknown; a later app login is not a signup.
        await tx.unsafe(
          `INSERT INTO user_signup_attribution (user_id, platform)
           VALUES ($1, $2)`,
          [user.id, parseClientPlatform(userData.signupPlatform)]
        );
        const hash = guestTokenHash(guestToken);
        if (hash) await linkGuestInTx(tx, hash, user.id, true);
        return { user, created: true };
      }

      // Defensive fallback for mixed deploys or any writer that does not take the
      // advisory lock. Under the locked path above, this branch should not run.
      await tx.unsafe(
        `DELETE FROM users WHERE id = $1`,
        [user.id]
      );

      const existing = await tx.unsafe<{ user_data: User }[]>(
        `SELECT row_to_json(u.*) as user_data
         FROM user_identities ui
         JOIN users u ON u.id = ui.user_id
         WHERE ui.provider = $1 AND ui.subject = $2
         LIMIT 1`,
        [identityData.provider, identityData.subject]
      );

      if (!existing[0]?.user_data) {
        throw new Error('Identity conflict occurred but existing user could not be loaded');
      }

      return { user: existing[0].user_data, created: false };
    });
  },

  async getById(id: string): Promise<User | null> {
    const [user] = await sql<User[]>`
      SELECT * FROM users WHERE id = ${id}
    `;
    if (!user) return null;
    const [shown] = await withPartnerNames(sql, [user]);
    return shown;
  },

  async getActiveByPhoneNumber(phoneNumber: string): Promise<User | null> {
    const [user] = await sql<User[]>`
      SELECT * FROM users
      WHERE phone_number = ${phoneNumber}
        AND is_ai = false
        AND is_deleted = false
        AND deleted_at IS NULL
        AND pending_deletion_at IS NULL
      LIMIT 1
    `;
    return user ?? null;
  },

  async getActiveOrPendingByPhoneNumber(phoneNumber: string): Promise<User | null> {
    const [user] = await sql<User[]>`
      SELECT * FROM users
      WHERE phone_number = ${phoneNumber}
        AND is_ai = false
        AND is_deleted = false
        AND deleted_at IS NULL
      ORDER BY pending_deletion_at NULLS LAST, updated_at DESC
      LIMIT 1
    `;
    return user ?? null;
  },

  async getPendingDeletionByEmail(email: string): Promise<User | null> {
    const [user] = await sql<User[]>`
      SELECT * FROM users
      WHERE lower(email) = lower(${email})
        AND is_ai = false
        AND is_deleted = false
        AND deleted_at IS NULL
        AND pending_deletion_at IS NOT NULL
      ORDER BY pending_deletion_at DESC
      LIMIT 1
    `;
    return user ?? null;
  },

  /**
   * Batch fetch users by IDs.
   * More efficient than calling getById in a loop (avoids N+1 queries).
   * Returns a Map for O(1) lookup by ID (unordered).
   */
  async getByIds(ids: string[], tx?: TransactionSql): Promise<Map<string, User>> {
    if (ids.length === 0) return new Map();

    const uniqueIds = [...new Set(ids)];
    const results = tx
      ? await tx.unsafe<User[]>('SELECT * FROM users WHERE id = ANY($1::uuid[])', [uniqueIds])
      : await sql<User[]>`
      SELECT * FROM users WHERE id = ANY(${sql.array(uniqueIds)}::uuid[])
    `;

    const shown = await withPartnerNames(tx ?? sql, results);
    return new Map(shown.map((user) => [user.id, user]));
  },

  /**
   * Admin: guest-inclusive user total for the CMS dashboard.
   * Registered accounts PLUS guest journeys that played at least one tracked
   * game, MINUS played journeys that later linked to an account (no
   * double-counting converters, whether new signups or existing members).
   * Single statement so the three components share one snapshot.
   */
  async getUserTotal(): Promise<{
    registered: number;
    guestsPlayed: number;
    converters: number;
    total: number;
  }> {
    const [row] = await sql<
      { registered: number; guests_played: number; converters: number; total: number }[]
    >`
      SELECT
        r.registered,
        g.played AS guests_played,
        g.converters,
        r.registered + g.played - g.converters AS total
      FROM (
        SELECT count(*) FILTER (
          WHERE NOT u.is_ai AND NOT u.is_seed AND NOT u.is_deleted
            AND u.deleted_at IS NULL AND NOT u.is_guest
        )::int AS registered
        FROM users u
      ) r
      CROSS JOIN (
        SELECT
          count(*) FILTER (WHERE first_play_at IS NOT NULL)::int AS played,
          count(*) FILTER (WHERE first_play_at IS NOT NULL AND linked_user_id IS NOT NULL)::int AS converters
        FROM guest_journeys
      ) g
    `;
    return {
      registered: row.registered,
      guestsPlayed: row.guests_played,
      converters: row.converters,
      total: row.total,
    };
  },

  async searchByNickname(query: string, excludeUserId: string, limit = 20): Promise<Array<{
    id: string;
  nickname: string | null;
  avatar_url: string | null;
  avatar_customization: Json | null;
  total_xp: number;
    ranked_rp: number | null;
    ranked_tier: string | null;
    ranked_placement_status: 'unplaced' | 'in_progress' | 'placed' | null;
    ranked_placement_played: number | null;
    ranked_placement_required: number | null;
    ranked_placement_wins: number | null;
    ranked_current_win_streak: number | null;
    ranked_last_ranked_match_at: string | null;
  }>> {
    // Escape LIKE metacharacters (% and _) to match literals, not wildcards
    // Replace backslash first to avoid double-escaping, then escape % and _
    const escapedQuery = query.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
    const pattern = `%${escapedQuery}%`;
    return sql<Array<{
      id: string;
      nickname: string | null;
      avatar_url: string | null;
      avatar_customization: Json | null;
      total_xp: number;
      ranked_rp: number | null;
      ranked_tier: string | null;
      ranked_placement_status: 'unplaced' | 'in_progress' | 'placed' | null;
      ranked_placement_played: number | null;
      ranked_placement_required: number | null;
      ranked_placement_wins: number | null;
      ranked_current_win_streak: number | null;
      ranked_last_ranked_match_at: string | null;
    }>>`
      SELECT
        u.id,
        u.nickname,
        u.avatar_url,
        u.avatar_customization,
        u.total_xp,
        rp.rp AS ranked_rp,
        rp.tier AS ranked_tier,
        rp.placement_status AS ranked_placement_status,
        rp.placement_played AS ranked_placement_played,
        rp.placement_required AS ranked_placement_required,
        rp.placement_wins AS ranked_placement_wins,
        rp.current_win_streak AS ranked_current_win_streak,
        rp.last_ranked_match_at AS ranked_last_ranked_match_at
      FROM users u
      LEFT JOIN ranked_profiles rp ON rp.user_id = u.id
      WHERE (u.is_ai = false OR u.ai_kind = 'persistent')
        AND u.is_guest = false
        AND u.partner_slug IS NULL
        AND u.role <> 'partner_staff'
        AND u.is_deleted = false
        AND u.deleted_at IS NULL
        AND u.pending_deletion_at IS NULL
        AND u.nickname IS NOT NULL
        AND u.id != ${excludeUserId}
        AND u.nickname ILIKE ${pattern} ESCAPE '\\'
      ORDER BY (lower(u.nickname) = lower(${query})) DESC, rp.rp DESC NULLS LAST, u.id
      LIMIT ${limit}
    `;
  },

  /**
   * Admin: paginated, searchable list of real users joined with ranked + wallet
   * data. Mirrors the active-user filters used by searchByNickname (excludes AI,
   * seed, deleted and pending-deletion accounts) so the admin list matches the
   * set of users that can actually appear on the leaderboard.
   */
  async listUsersForAdmin(params: {
    search?: string;
    page: number;
    limit: number;
    orderBy: 'created_at' | 'total_xp' | 'rp' | 'nickname';
    orderDir: 'asc' | 'desc';
  }): Promise<{
    items: Array<{
      id: string;
      email: string | null;
      nickname: string | null;
      country: string | null;
      avatar_url: string | null;
      total_xp: number;
      coins: number;
      created_at: string;
      is_banned: boolean;
      ranked_rp: number | null;
      ranked_tier: string | null;
      ranked_placement_status: 'unplaced' | 'in_progress' | 'placed' | null;
    }>;
    total: number;
  }> {
    const offset = (params.page - 1) * params.limit;

    // Escape LIKE metacharacters so the search term matches literally.
    const searchPattern = params.search
      ? `%${params.search.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
      : null;
    // Partner players are shown, searched and sorted by their partner name, never the internal handle. The member
    // query plan stays as it was: names are overlaid on the page afterwards, and the partner lookups only touch
    // partner rows.
    const searchFilter = searchPattern
      ? sql`AND ((u.partner_slug IS NULL AND u.nickname ILIKE ${searchPattern} ESCAPE '\\') OR u.email ILIKE ${searchPattern} ESCAPE '\\'
          OR u.id IN (SELECT pp.user_id FROM partner_players pp WHERE pp.display_name ILIKE ${searchPattern} ESCAPE '\\'))`
      : sql``;
    const sortByName = params.orderBy === 'nickname';

    const activeFilters = sql`
      u.is_ai = false
      AND u.is_seed = false
      AND u.is_deleted = false
      AND u.deleted_at IS NULL
      AND u.pending_deletion_at IS NULL
    `;

    // Whitelisted ORDER BY — never interpolate the raw column/direction.
    const direction = params.orderDir === 'asc' ? sql`ASC` : sql`DESC`;
    const orderClause = (() => {
      switch (params.orderBy) {
        case 'total_xp':
          return sql`u.total_xp ${direction}, u.created_at DESC`;
        case 'rp':
          return sql`rp.rp ${direction} NULLS LAST, u.created_at DESC`;
        case 'nickname':
          return sql`COALESCE(pp.display_name, u.nickname) ${direction} NULLS LAST, u.created_at DESC`;
        case 'created_at':
        default:
          return sql`u.created_at ${direction}`;
      }
    })();

    const [totalRow] = await sql<{ total: number }[]>`
      SELECT COUNT(*)::int AS total
      FROM users u
      WHERE ${activeFilters}
      ${searchFilter}
    `;

    const items = await sql<Array<{
      id: string;
      email: string | null;
      nickname: string | null;
      country: string | null;
      avatar_url: string | null;
      total_xp: number;
      coins: number;
      created_at: string;
      is_banned: boolean;
      ranked_rp: number | null;
      ranked_tier: string | null;
      ranked_placement_status: 'unplaced' | 'in_progress' | 'placed' | null;
    }>>`
      SELECT
        u.id,
        u.email,
        u.nickname,
        u.partner_slug,
        u.country,
        u.avatar_url,
        u.total_xp,
        u.coins,
        u.created_at,
        u.is_banned,
        rp.rp AS ranked_rp,
        rp.tier AS ranked_tier,
        rp.placement_status AS ranked_placement_status
      FROM users u
      LEFT JOIN ranked_profiles rp ON rp.user_id = u.id
      ${sortByName ? sql`LEFT JOIN partner_players pp ON pp.user_id = u.id AND u.partner_slug IS NOT NULL` : sql``}
      WHERE ${activeFilters}
      ${searchFilter}
      ORDER BY ${orderClause}
      LIMIT ${params.limit}
      OFFSET ${offset}
    `;

    const shown = await withPartnerNames(sql, items as unknown as User[]);
    return {
      items: shown.map(({ partner_slug: _partnerSlug, ...item }) => item) as unknown as typeof items,
      total: totalRow?.total ?? 0,
    };
  },

  /**
   * Admin: set a user's total_xp to an absolute value. Level is recomputed on
   * read from total_xp, so this is a safe single-column write.
   */
  async setTotalXp(userId: string, totalXp: number): Promise<number | null> {
    const [row] = await sql<{ total_xp: number }[]>`
      UPDATE users
      SET total_xp = ${totalXp}, updated_at = NOW()
      WHERE id = ${userId}
      RETURNING total_xp
    `;
    return row?.total_xp ?? null;
  },

  /**
   * Set or clear the ban state on an account. Soft + reversible: clearing the
   * ban leaves all other history intact. `metadata` snapshots state the ban
   * action mutates (e.g. pre-ban RP) so unban can restore it; it is cleared on
   * unban.
   */
  async setBanState(
    userId: string,
    banned: boolean,
    options: { reason?: string | null; metadata?: Json | null } = {}
  ): Promise<User | null> {
    const [user] = await sql<User[]>`
      UPDATE users
      SET
        is_banned = ${banned},
        -- Preserve the original banned_at across re-bans (idempotent retries /
        -- reason refreshes); only stamp it on the first transition into banned.
        banned_at = ${banned ? sql`COALESCE(banned_at, NOW())` : null},
        ban_reason = ${banned ? options.reason ?? null : null},
        ban_metadata = ${banned ? sql.json((options.metadata ?? null) as Json) : null},
        updated_at = NOW()
      WHERE id = ${userId}
      RETURNING *
    `;
    return user ?? null;
  },

  /**
   * Delete an AI-only user. Refuses to delete non-AI rows as a safety guard.
   * Used during dev quick-match cleanup when the match was never created.
   */
  /**
   * Guest tombstone: the row stays (grid claims / series winners / lobby hosts
   * reference it with RESTRICT), its identifying fields go. nickname → NULL so
   * the claimable-nickname unique index never collides on a shared placeholder.
   */
  async tombstoneGuest(id: string): Promise<boolean> {
    const result = await sql`
      UPDATE users
      SET nickname = NULL, email = NULL, phone_number = NULL, avatar_url = NULL, avatar_customization = NULL,
          country = NULL, favorite_club = NULL, updated_at = now()
      WHERE id = ${id} AND is_guest = true
    `;
    return result.count > 0;
  },

  async deleteAiUser(id: string): Promise<boolean> {
    const result = await sql`
      DELETE FROM users
      WHERE id = ${id}
        AND is_ai = true
        AND ai_kind IN ('ephemeral', 'auction')
    `;
    return result.count > 0;
  },

  /**
   * Of these Star Pack parts, the ones this account does not own. The user row is locked first, as a refund does, so a
   * look saved in the same transaction can't outlive a refund that lands at the same moment.
   */
  async unownedPackPartsInTx(tx: TransactionSql, id: string, worn: Array<{ slot: string; partId: string }>): Promise<Array<{ slot: string; partId: string }>> {
    await tx.unsafe('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [id]);
    const owned = await tx.unsafe<Array<{ part: string }>>(
      `SELECT p.metadata->>'avatarPartId' AS part FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id
       WHERE ui.user_id = $1 AND p.type = 'avatar' AND p.metadata->>'avatarPartId' = ANY($2::text[])`,
      [id, worn.map((w) => w.partId)]
    );
    const has = new Set(owned.map((row) => row.part));
    return worn.filter((w) => !has.has(w.partId));
  },

  async update(id: string, data: UpdateUserData, tx?: TransactionSql): Promise<User | null> {
    const db = tx ? (tx as unknown as typeof sql) : sql;
    const phoneNumber = normalizeOptionalText(data.phoneNumber);
    const phoneVerifiedAt =
      data.phoneNumber !== undefined && !phoneNumber
        ? null
        : data.phoneVerifiedAt ?? null;
    // Use CASE to only update fields that are explicitly provided (not undefined)
    // undefined = keep existing, null = set to null, value = set to value
    const assignments = db`
        nickname = CASE WHEN ${data.nickname !== undefined} THEN ${data.nickname ?? null} ELSE nickname END,
        country = CASE WHEN ${data.country !== undefined} THEN ${data.country ?? null} ELSE country END,
        phone_number = CASE WHEN ${data.phoneNumber !== undefined} THEN ${phoneNumber} ELSE phone_number END,
        phone_verified_at = CASE
          WHEN ${data.phoneNumber !== undefined && !phoneNumber} THEN null
          WHEN ${data.phoneVerifiedAt !== undefined} THEN ${phoneVerifiedAt}
          ELSE phone_verified_at
        END,
        avatar_url = CASE WHEN ${data.avatarUrl !== undefined} THEN ${data.avatarUrl ?? null} ELSE avatar_url END,
        avatar_customization = CASE
          WHEN ${data.avatarCustomization === undefined} THEN avatar_customization
          WHEN ${data.keepStoredFrame === true} AND ${db.json((data.avatarCustomization ?? null) as Json)}::jsonb IS NOT NULL
               AND avatar_customization ? 'frame' AND left(avatar_customization->>'frame', 9) <> 'frame_wl_'
            THEN ${db.json((data.avatarCustomization ?? null) as Json)}::jsonb || jsonb_build_object('frame', avatar_customization->'frame')
          ELSE ${db.json((data.avatarCustomization ?? null) as Json)}::jsonb
        END,
        favorite_club = CASE WHEN ${data.favoriteClub !== undefined} THEN ${data.favoriteClub ?? null} ELSE favorite_club END,
        preferred_language = CASE WHEN ${data.preferredLanguage !== undefined} THEN ${data.preferredLanguage ?? null} ELSE preferred_language END,
        onboarding_complete = CASE WHEN ${data.onboardingComplete !== undefined} THEN ${data.onboardingComplete ?? false} ELSE onboarding_complete END,
        updated_at = NOW()
    `;

    if (!data.enforceAffiliationLock) {
      const [user] = await db<User[]>`
        UPDATE users
        SET ${assignments}
        WHERE id = ${id}
          ${data.expectedPhoneNumber === undefined ? db`` : db`
            AND phone_number IS NOT DISTINCT FROM ${data.expectedPhoneNumber}::text
            AND (phone_number IS DISTINCT FROM ${phoneNumber}::text OR phone_verified_at IS NULL)
          `}
        RETURNING *
      `;
      return user ?? null;
    }

    // Moving between two different countries/clubs is a switch; setting one for
    // the first time or resubmitting the same (any spelling of a club) is not.
    // Leaving a club is no switch either, but leaves a mark in club_changed_at
    // (the epoch when it was empty), so the club picked after it is one.
    const newClub = data.favoriteClub ?? null;
    const [user] = await db<User[]>`
      WITH current_row AS (
        SELECT id, country AS old_country, favorite_club AS old_club,
               club_changed_at AS old_club_changed_at, country_changed_at AS old_country_changed_at
        FROM users
        WHERE id = ${id}
        FOR UPDATE
      ), flags AS (
        SELECT
          id AS flag_id, old_club_changed_at, old_country_changed_at,
          (${data.country !== undefined} AND old_country IS NOT NULL
            AND old_country IS DISTINCT FROM ${data.country ?? null}::text) AS country_switch,
          (${data.favoriteClub !== undefined} AND ${newClub}::text IS NULL
            AND NULLIF(btrim(old_club), '') IS NOT NULL) AS club_left,
          (${data.favoriteClub !== undefined} AND ${newClub}::text IS NOT NULL
            AND CASE WHEN NULLIF(btrim(old_club), '') IS NULL THEN old_club_changed_at IS NOT NULL ELSE COALESCE(
              (SELECT club_id FROM leaderboard_club_aliases WHERE alias = lower(btrim(old_club))),
              lower(btrim(old_club))
            ) IS DISTINCT FROM COALESCE(
              (SELECT club_id FROM leaderboard_club_aliases WHERE alias = lower(btrim(${newClub}::text))),
              lower(btrim(${newClub}::text))
            ) END) AS club_switch
        FROM current_row
      )
      UPDATE users
      SET ${assignments},
        club_changed_at = CASE
          WHEN flags.club_switch THEN NOW()
          WHEN flags.club_left THEN COALESCE(club_changed_at, 'epoch'::timestamptz)
          ELSE club_changed_at
        END,
        country_changed_at = CASE WHEN flags.country_switch THEN NOW() ELSE country_changed_at END
      FROM flags
      WHERE users.id = flags.flag_id
        AND (NOT flags.club_switch OR flags.old_club_changed_at IS NULL
             OR flags.old_club_changed_at < NOW() - INTERVAL '30 days')
        AND (NOT flags.country_switch OR flags.old_country_changed_at IS NULL
             OR flags.old_country_changed_at < NOW() - INTERVAL '30 days')
      RETURNING users.*
    `;
    return user ?? null;
  },

  async requestDeletion(id: string): Promise<User | null> {
    // Idempotent: re-calling on a user already pending deletion returns the existing
    // timestamps unchanged. updated_at only bumps on the first scheduling so we don't
    // create spurious audit entries or invalidate caches on no-op repeats.
    // AI users are excluded: account deletion is a human-account flow, and letting it
    // schedule a synthetic user would give deletion automation a path to roster bots.
    const [user] = await sql<User[]>`
      UPDATE users
      SET
        deletion_requested_at = COALESCE(deletion_requested_at, NOW()),
        pending_deletion_at = COALESCE(pending_deletion_at, NOW() + INTERVAL '30 days'),
        updated_at = CASE WHEN pending_deletion_at IS NULL THEN NOW() ELSE updated_at END
      WHERE id = ${id}
        AND is_ai = false
        AND is_deleted = false
        AND deleted_at IS NULL
      RETURNING *
    `;
    return user ?? null;
  },

  async cancelPendingDeletion(id: string): Promise<User | null> {
    // Cancellable until the row is actually finalized (is_deleted=true). Don't gate on
    // pending_deletion_at > NOW(): the cron may run hourly/nightly, and if it's late we
    // still want the user/admin to be able to recover the account.
    const [user] = await sql<User[]>`
      UPDATE users
      SET
        deletion_requested_at = NULL,
        pending_deletion_at = NULL,
        updated_at = NOW()
      WHERE id = ${id}
        AND pending_deletion_at IS NOT NULL
        AND deleted_at IS NULL
        AND is_deleted = false
      RETURNING *
    `;
    return user ?? null;
  },

  /**
   * Atomically bump the rolling 24h early-forfeit counter for a user and
   * return the new count. The window opens on the first early forfeit and
   * stays open for 24h; the next early forfeit after expiry resets the
   * counter to 1 and opens a fresh window.
   *
   * Used by the ranked early-forfeit penalty: 4+ early-forfeits in the
   * window trigger a 100 RP deduction.
   */
  async bumpEarlyForfeitCount(userId: string, matchId: string): Promise<number> {
    return sql.begin(async (tx) => {
      const inserted = await tx.unsafe<{ match_id: string }[]>(
        `INSERT INTO ranked_early_forfeit_events (match_id, user_id)
         VALUES ($1, $2)
         ON CONFLICT (match_id, user_id) DO NOTHING
         RETURNING match_id`,
        [matchId, userId]
      );

      if (inserted.length > 0) {
        const rows = await tx.unsafe<{ early_forfeit_count: number }[]>(
          `UPDATE users
           SET
             early_forfeit_count = CASE
               WHEN early_forfeit_window_started_at IS NULL
                 OR early_forfeit_window_started_at <= NOW() - INTERVAL '24 hours'
               THEN 1
               ELSE early_forfeit_count + 1
             END,
             early_forfeit_window_started_at = CASE
               WHEN early_forfeit_window_started_at IS NULL
                 OR early_forfeit_window_started_at <= NOW() - INTERVAL '24 hours'
               THEN NOW()
               ELSE early_forfeit_window_started_at
             END,
             updated_at = NOW()
           WHERE id = $1
           RETURNING early_forfeit_count`,
          [userId]
        );
        return rows[0]?.early_forfeit_count ?? 0;
      }

      const rows = await tx.unsafe<{ early_forfeit_count: number }[]>(
        `SELECT early_forfeit_count FROM users WHERE id = $1`,
        [userId]
      );
      return rows[0]?.early_forfeit_count ?? 0;
    });
  },

  /**
   * Current quota state, derived from nickname_history (the single source of
   * truth — there are deliberately no counter columns on `users`).
   * Read-only; used to shape responses and error payloads, never to authorize a
   * change (that decision is made atomically in changeNicknameInTx).
   */
  async getNicknameQuota(userId: string): Promise<NicknameQuota> {
    const rows = await sql<{ counted_changes: number; last_counted_at: Date | null }[]>`
      SELECT
        COUNT(*)::int AS counted_changes,
        MAX(changed_at) AS last_counted_at
      FROM nickname_history
      WHERE user_id = ${userId} AND counted
    `;
    const countedChanges = rows[0]?.counted_changes ?? 0;
    const lastCountedAt = rows[0]?.last_counted_at ?? null;

    if (countedChanges < NICKNAME_FREE_CHANGES || !lastCountedAt) {
      return { countedChanges, nextChangeAt: null };
    }
    const next = new Date(lastCountedAt.getTime() + NICKNAME_COOLDOWN_DAYS * 86_400_000);
    return {
      countedChanges,
      nextChangeAt: next.getTime() > Date.now() ? next.toISOString() : null,
    };
  },

  /**
   * Publishable previous nicknames, newest first.
   *
   * `counted` is normally both the quota marker AND the publish marker, so an
   * uncounted row is invisible here. Admin renames of ROSTER BOTS are the one
   * exception: they are written uncounted (an operator edit must not spend the
   * bot's 2 free renames) but must still appear publicly, because a bot whose
   * name silently changed with no history is distinguishable from a human — the
   * exact tell the roster exists to avoid.
   *
   * Scoped to bots on purpose. An admin rename of a HUMAN stays hidden, which
   * is the pre-existing behaviour; widening it would retroactively publish
   * support-initiated renames real users never consented to show.
   */
  async getPublicNicknameHistory(userId: string, limit = 10): Promise<NicknameHistoryEntry[]> {
    const rows = await sql<{ nickname: string; changed_at: Date }[]>`
      SELECT h.old_nickname AS nickname, h.changed_at
      FROM nickname_history h
      WHERE h.user_id = ${userId}
        AND h.old_nickname IS NOT NULL
        AND (
          h.counted
          OR (
            h.changed_by = 'admin'
            AND EXISTS (
              SELECT 1 FROM users u
              WHERE u.id = h.user_id AND u.is_ai = true
            )
          )
        )
      ORDER BY h.changed_at DESC
      LIMIT ${limit}
    `;
    return rows.map((row) => ({
      nickname: row.nickname,
      changedAt: row.changed_at.toISOString(),
    }));
  },

  /**
   * Atomically apply a nickname change and log it.
   *
   * Enforcement lives in SQL, not JS: a read-then-write would let two concurrent
   * PUT /users/me calls both observe `counted < FREE` and double-spend the
   * quota (there is no rate limiting on that route). The row lock on `users`
   * serializes same-user writers, so the second transaction only evaluates its
   * gate after the first has committed its history row.
   *
   * Returns null when the quota gate rejected the change; the caller turns that
   * into NICKNAME_CHANGE_COOLDOWN.
   */
  async changeNicknameInTx(params: {
    userId: string;
    oldNickname: string | null;
    newNickname: string;
    changedBy: NicknameChangeSource;
    counted: boolean;
    /**
     * Join the CALLER's transaction instead of opening our own.
     *
     * Required for any caller that must roll the rename back together with
     * sibling writes (the bot tuning PATCH). Without it this method calls the
     * module-level `sql.begin`, which takes a SEPARATE POOL CONNECTION and
     * COMMITS INDEPENDENTLY — verified empirically: a rename issued from inside
     * a failing outer transaction survived the outer rollback. postgres.js also
     * exposes no `tx.begin`, so a savepoint is not an alternative here.
     */
    tx?: TransactionSql;
  }): Promise<User | null> {
    const { userId, oldNickname, newNickname, changedBy, counted, tx: callerTx } = params;
    // User-driven renames are never identity-derived; only createWithIdentity
    // writes those rows.
    const identityDerived = false;

    const run = async (tx: TransactionSql) => {
      // Serializes concurrent renames of THIS user. Must come first: the gate
      // below reads nickname_history, which this lock does not itself cover.
      await tx.unsafe(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [userId]);

      if (counted) {
        const gated = await tx.unsafe<{ id: string }[]>(
          `INSERT INTO nickname_history
             (user_id, old_nickname, new_nickname, changed_by, counted, identity_derived)
           SELECT $1, $2, $3, $4, true, $5
           WHERE (SELECT count(*) FROM nickname_history WHERE user_id = $1 AND counted) < $6
              OR (SELECT max(changed_at) FROM nickname_history WHERE user_id = $1 AND counted)
                 <= now() - ($7::int * INTERVAL '1 day')
           RETURNING id`,
          [userId, oldNickname, newNickname, changedBy, identityDerived,
           NICKNAME_FREE_CHANGES, NICKNAME_COOLDOWN_DAYS]
        );
        // Gate rejected: no quota left and the cooldown has not elapsed.
        if (gated.length === 0) return null;
      } else {
        await tx.unsafe(
          `INSERT INTO nickname_history
             (user_id, old_nickname, new_nickname, changed_by, counted, identity_derived)
           VALUES ($1, $2, $3, $4, false, $5)`,
          [userId, oldNickname, newNickname, changedBy, identityDerived]
        );
      }

      const rows = await tx.unsafe<User[]>(
        `UPDATE users SET nickname = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [userId, newNickname]
      );
      return rows[0] ?? null;
    };

    // Joining the caller's tx keeps the users-row FOR UPDATE inside their
    // transaction, so their lock order (users first) is preserved.
    return callerTx ? run(callerTx) : sql.begin(run);
  },

  /** True once the one-shot onboarding naming pass has been consumed. */
  async hasConsumedSignupNaming(userId: string): Promise<boolean> {
    const rows = await sql<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM nickname_history
        WHERE user_id = ${userId} AND changed_by = 'signup'
        LIMIT 1
      ) AS exists
    `;
    return rows[0]?.exists ?? false;
  },

  /** The user's OAuth identity-derived name, if any — never publishable. */
  async getIdentityDerivedNickname(userId: string): Promise<string | null> {
    const rows = await sql<{ new_nickname: string }[]>`
      SELECT new_nickname FROM nickname_history
      WHERE user_id = ${userId} AND identity_derived
      ORDER BY changed_at ASC
      LIMIT 1
    `;
    return rows[0]?.new_nickname ?? null;
  },
};
