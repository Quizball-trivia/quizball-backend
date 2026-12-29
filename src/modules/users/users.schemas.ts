import { flairSchema } from '../badges/badges.schemas.js';
import type { Flair } from '../badges/badges.flair.js';
import { z } from 'zod';
import type { UserStatsSummary, HeadToHeadSummary } from '../stats/stats.service.js';
import type { RankedUserRankResult } from '../ranked/ranked.types.js';
import type { PlacementStatus, RankedTier } from '../ranked/ranked.types.js';
import { headToHeadResponseSchema, statsSummaryResponseSchema } from '../stats/stats.schemas.js';
import { progressionResponseSchema, type ProgressionResponse } from '../progression/progression.schemas.js';
import { getProgressionFromTotalXp } from '../progression/progression.logic.js';
import { rankedProfileResponseSchema } from '../ranked/ranked.schemas.js';
import { friendStatusSchema } from '../friends/friends.schemas.js';
import { avatarCustomizationSchema, parseStoredAvatarCustomization } from './avatar-customization.js';
import { countryCodeSchema, i18nFieldSchema } from '../../http/schemas/shared.js';

export const userRoleSchema = z.enum(['admin', 'user', 'partner_staff', 'local_editor']);
export type UserRole = z.infer<typeof userRoleSchema>;

/**
 * userId path parameter schema.
 */
export const userIdParamSchema = z.object({
  userId: z.string().uuid(),
});

export type UserIdParam = z.infer<typeof userIdParamSchema>;

export const nicknameParamSchema = z.object({
  // Raw handle from the URL — length-bounded only (identity-derived
  // nicknames can exceed the 50-char profile cap); matching is done
  // case-insensitively against the claimable-nickname unique index.
  nickname: z.string().min(1).max(100),
});

export const resolveNicknameResponseSchema = z.object({
  user_id: z.string().uuid(),
  nickname: z.string(),
});

/**
 * User response schema.
 */
export const userResponseSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email().nullable(),
  phone_number: z.string().nullable(),
  phone_verified_at: z.string().datetime().nullable(),
  role: userRoleSchema,
  nickname: z.string().nullable(),
  country: z.string().nullable(),
  avatar_url: z.string().url().nullable(),
  avatar_customization: avatarCustomizationSchema.nullable(),
  favorite_club: z.string().nullable(),
  preferred_language: z.string().nullable(),
  onboarding_complete: z.boolean(),
  progression: progressionResponseSchema,
  created_at: z.string().datetime(),
  /**
   * Nickname quota, present only on the caller's own /me responses. Omitted
   * rather than defaulted elsewhere (onboarding, phone-link, admin actions):
   * a plausible-but-wrong number is worse than an absent one.
   */
  nickname_changes_remaining: z.number().int().nonnegative().optional(),
  nickname_changes_total: z.number().int().nonnegative().optional(),
  nickname_next_change_at: z.string().datetime().nullable().optional(),
});

export type UserResponse = z.infer<typeof userResponseSchema>;

export const accountDeletionResponseSchema = z.object({
  deletionRequestedAt: z.string().datetime(),
  pendingDeletionAt: z.string().datetime(),
});

export type AccountDeletionResponse = z.infer<typeof accountDeletionResponseSchema>;

/**
 * Update profile request schema.
 */
export const updateProfileSchema = z.object({
  nickname: z.string().min(1).max(50).optional(),
  country: countryCodeSchema.optional(),
  avatar_url: z.string().url().nullable().optional(),
  avatar_customization: avatarCustomizationSchema.nullable().optional(),
  // Null: no club any more. An empty text stays refused, so an old app's empty field never clears a club.
  favorite_club: z.string().min(1).max(100).nullable().optional(),
  preferred_language: z.string().min(2).max(10).optional(),
});

export type UpdateProfileRequest = z.infer<typeof updateProfileSchema>;

/**
 * Convert database User to API response format.
 */
export function toUserResponse(user: {
  id: string;
  email: string | null;
  phone_number?: string | null;
  phone_verified_at?: string | null;
  role: string;
  nickname: string | null;
  country: string | null;
  avatar_url: string | null;
  avatar_customization?: unknown;
  favorite_club: string | null;
  preferred_language: string | null;
  onboarding_complete: boolean;
  total_xp: number;
  created_at: string;
},
  /**
   * Nickname quota for the caller's own profile. Optional so the many callers
   * that don't need it stay synchronous. When omitted, both quota fields are
   * absent from the response rather than defaulted to a plausible guess.
   */
  nicknameQuota?: { changesRemaining: number; changesTotal: number; nextChangeAt: string | null }
): UserResponse {
  return {
    id: user.id,
    email: user.email,
    phone_number: user.phone_number ?? null,
    phone_verified_at: user.phone_verified_at ?? null,
    role: user.role as UserRole,
    nickname: user.nickname,
    country: user.country,
    avatar_url: user.avatar_url,
    avatar_customization: parseStoredAvatarCustomization(user.avatar_customization),
    favorite_club: user.favorite_club,
    preferred_language: user.preferred_language,
    onboarding_complete: user.onboarding_complete,
    progression: getProgressionFromTotalXp(user.total_xp),
    created_at: user.created_at,
    ...(nicknameQuota
      ? {
          nickname_changes_remaining: nicknameQuota.changesRemaining,
          nickname_changes_total: nicknameQuota.changesTotal,
          nickname_next_change_at: nicknameQuota.nextChangeAt,
        }
      : {}),
  };
}

/**
 * Public profile response — excludes private fields (email, preferred_language, onboarding_complete).
 */
export interface PublicProfileData {
  user: {
    id: string;
    nickname: string | null;
    avatar_url: string | null;
    avatar_customization?: unknown;
    country: string | null;
    favorite_club: string | null;
    total_xp: number;
  };
  progression: ProgressionResponse;
  ranked: {
    rp: number;
    tier: RankedTier;
    placementStatus: PlacementStatus;
    placementPlayed: number;
    placementRequired: number;
    placementWins: number;
    currentWinStreak: number;
    lastRankedMatchAt: string | null;
  } | null;
  stats: UserStatsSummary;
  headToHead: HeadToHeadSummary | null;
  globalRank: Pick<RankedUserRankResult, 'rank' | 'total'> | null;
  countryRank: Pick<RankedUserRankResult, 'rank' | 'total'> | null;
  previousNicknames: Array<{ nickname: string; changedAt: string }>;
  /** The card animation a viewer sees play (null: switched off, or items off). */
  cardAnimation?: string | null;
  /** This player's place on the global Tic Tac Toe / Auction boards (null: not on it). */
  boards?: { ticTacToe: BoardPlace | null; auction: BoardPlace | null };
  /** Season 3: frame + stamp, earned title, 3 pinned badges (null: switched off or not loaded). */
  flair?: Flair | null;
}

interface BoardPlace {
  rank: number;
  total: number;
  points: number;
}

const boardPlaceSchema = z.object({
  rank: z.number().int(),
  total: z.number().int(),
  points: z.number().int(),
});

const rankPositionSchema = z.object({
  rank: z.number().int(),
  total: z.number().int(),
});

export const publicProfileResponseSchema = z.object({
  id: z.string().uuid(),
  nickname: z.string().nullable(),
  avatarUrl: z.string().url().nullable(),
  avatarCustomization: avatarCustomizationSchema.nullable(),
  country: z.string().nullable(),
  favoriteClub: z.string().nullable(),
  progression: progressionResponseSchema,
  ranked: rankedProfileResponseSchema.nullable(),
  stats: statsSummaryResponseSchema,
  headToHead: headToHeadResponseSchema.nullable(),
  globalRank: rankPositionSchema.nullable(),
  countryRank: rankPositionSchema.nullable(),
  /** Previous nicknames, newest first (max 10), Steam-style. */
  previousNicknames: z.array(
    z.object({
      nickname: z.string(),
      changedAt: z.string().datetime(),
    })
  ),
  /** Season 3: the card animation that plays on this profile (null: switched off). */
  cardAnimation: z.string().nullable().optional(),
  /** Season 3: places on the global Tic Tac Toe and Auction boards (null: not on that board). */
  boards: z
    .object({
      ticTacToe: boardPlaceSchema.nullable(),
      auction: boardPlaceSchema.nullable(),
    })
    .optional(),
  /** Season 3: frame + stamp, earned title and 3 pinned badges (null: switched off). */
  flair: flairSchema.nullable().optional(),
});

export type PublicProfileResponse = z.infer<typeof publicProfileResponseSchema>;

export const achievementResponseSchema = z.object({
  id: z.string(),
  title: i18nFieldSchema,
  description: i18nFieldSchema,
  icon: z.string(),
  unlocked: z.boolean(),
  progress: z.number().int().nonnegative(),
  target: z.number().int().positive(),
  unlockedAt: z.string().datetime().nullable(),
});

export const achievementsResponseSchema = z.object({
  achievements: z.array(achievementResponseSchema),
});

export type AchievementResponse = z.infer<typeof achievementResponseSchema>;
export type AchievementsResponse = z.infer<typeof achievementsResponseSchema>;

export function toPublicProfileResponse(data: PublicProfileData) {
  return {
    id: data.user.id,
    nickname: data.user.nickname,
    avatarUrl: data.user.avatar_url,
    avatarCustomization: parseStoredAvatarCustomization(data.user.avatar_customization),
    country: data.user.country,
    favoriteClub: data.user.favorite_club,
    progression: data.progression,
    ranked: data.ranked,
    stats: data.stats,
    headToHead: data.headToHead,
    globalRank: data.globalRank,
    countryRank: data.countryRank,
    previousNicknames: data.previousNicknames,
    cardAnimation: data.cardAnimation ?? null,
    boards: data.boards ?? { ticTacToe: null, auction: null },
    flair: data.flair ?? null,
  };
}

export function toAchievementsResponse(data: AchievementResponse[]) {
  return {
    achievements: data,
  };
}

export function toAccountDeletionResponse(data: {
  deletionRequestedAt: string;
  pendingDeletionAt: string;
}): AccountDeletionResponse {
  return {
    deletionRequestedAt: data.deletionRequestedAt,
    pendingDeletionAt: data.pendingDeletionAt,
  };
}

/**
 * User search query schema.
 */
export const userSearchQuerySchema = z.object({
  q: z.string().min(1).max(50),
});

export type UserSearchQuery = z.infer<typeof userSearchQuerySchema>;

/**
 * User search result item schema.
 */
export const userSearchResultSchema = z.object({
  id: z.string().uuid(),
  nickname: z.string().nullable(),
  avatarUrl: z.string().url().nullable(),
  avatarCustomization: avatarCustomizationSchema.nullable(),
  level: z.number().int().positive(),
  // Search filters out deleted/pending users so this is always false here, but the
  // field stays in the shape so frontend types stay consistent across endpoints.
  pendingDeletion: z.boolean(),
  ranked: rankedProfileResponseSchema.nullable(),
  friendStatus: friendStatusSchema,
  ballId: z.string().optional(),
});

export const userSearchResponseSchema = z.object({
  results: z.array(userSearchResultSchema),
});

export type UserSearchResult = z.infer<typeof userSearchResultSchema>;
export type UserSearchResponse = z.infer<typeof userSearchResponseSchema>;

/**
 * Admin: list-all-users query.
 * Paginated + searchable by nickname/email. orderBy is whitelisted to columns
 * the repo knows how to sort by safely.
 */
export const adminUsersListQuerySchema = z.object({
  search: z.string().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(25),
  orderBy: z
    .enum(['created_at', 'total_xp', 'rp', 'nickname'])
    .optional()
    .default('created_at'),
  orderDir: z.enum(['asc', 'desc']).optional().default('desc'),
});

export type AdminUsersListQuery = z.infer<typeof adminUsersListQuerySchema>;

/**
 * Admin: ban an account. `zeroRp` defaults to true (snapshots + zeroes RP so the
 * banned account leaves the leaderboard; restored on unban).
 */
export const adminBanUserBodySchema = z.object({
  reason: z.string().min(1).max(500).optional(),
  zeroRp: z.boolean().optional().default(true),
});

export type AdminBanUserBody = z.infer<typeof adminBanUserBodySchema>;

/**
 * Admin: a player's rank in one game this season. `rp` is null when they have no rank row yet; the number is on the
 * game's leaderboard only once `placed`.
 */
export const adminGameRankSchema = z.object({
  rp: z.number().int().nullable(),
  placement_played: z.number().int().nonnegative(),
  placed: z.boolean(),
});

export type AdminGameRank = z.infer<typeof adminGameRankSchema>;

/** The three main ranked games an admin can set a rank in, by their rank-layer key. */
export const ADMIN_RANK_GAMES = { kickoff: 'zone_match', tic_tac_toe: 'football_grid', auction: 'auction' } as const;
export type AdminRankGame = keyof typeof ADMIN_RANK_GAMES;

/**
 * Admin: a single user row in the admin list, flattened with ranked + wallet data.
 */
export const adminUserListItemSchema = z.object({
  id: z.string().uuid(),
  email: z.string().nullable(),
  nickname: z.string().nullable(),
  country: z.string().nullable(),
  avatar_url: z.string().url().nullable(),
  total_xp: z.number().int().nonnegative(),
  level: z.number().int().positive(),
  rp: z.number().int().nullable(),
  tier: z.string().nullable(),
  placement_status: z.enum(['unplaced', 'in_progress', 'placed']).nullable(),
  // This season's rank in each main ranked game; null while no season is open.
  game_ranks: z.object({
    kickoff: adminGameRankSchema,
    tic_tac_toe: adminGameRankSchema,
    auction: adminGameRankSchema,
  }).nullable(),
  coins: z.number().int().nonnegative(),
  tickets: z.number().int().nonnegative()
    .describe('Deprecated: always 0. Tickets were removed; kept only for admin clients that still read it.'),
  created_at: z.string().datetime(),
  is_banned: z.boolean(),
});

export type AdminUserListItem = z.infer<typeof adminUserListItemSchema>;

export const adminUsersListResponseSchema = z.object({
  items: z.array(adminUserListItemSchema),
  page: z.number().int().positive(),
  limit: z.number().int().positive(),
  total: z.number().int().nonnegative(),
  totalPages: z.number().int().nonnegative(),
});

export type AdminUsersListResponse = z.infer<typeof adminUsersListResponseSchema>;

/**
 * Admin: guest-inclusive user total for the CMS dashboard.
 * total = registered + guestsPlayed - converters (played journeys later
 * linked to an account, new or existing, counted once) + tableDerby.
 */
export const adminUserTotalResponseSchema = z.object({
  registered: z.number().int().nonnegative(),
  guestsPlayed: z.number().int().nonnegative(),
  converters: z.number().int().nonnegative(),
  /** Table Derby's players ever registered (latest synced day; counts only). Included in total. */
  tableDerby: z.number().int().nonnegative().optional(),
  total: z.number().int().nonnegative(),
});

export type AdminUserTotalResponse = z.infer<typeof adminUserTotalResponseSchema>;

/**
 * Admin: set/grant progression (XP and/or RP).
 * Each field is optional; mode 'set' assigns an absolute value, 'delta' adds
 * (or subtracts) from the current value. At least one of xp/rp must be present.
 * Final values are clamped to >= 0 by the service.
 */
/** The most XP and old-ladder RP an admin edit can leave (far above any real value, far inside the columns' range). */
export const ADMIN_XP_MAX = 1_000_000_000;
export const ADMIN_LADDER_RP_MAX = 1_000_000;

// Bounded, so a typo is refused by the request and never reaches the database as an out-of-range number.
const xpAdjustmentSchema = z.object({
  mode: z.enum(['set', 'delta']),
  value: z.number().int().min(-ADMIN_XP_MAX).max(ADMIN_XP_MAX),
});
const progressionAdjustmentSchema = z.object({
  mode: z.enum(['set', 'delta']),
  value: z.number().int().min(-ADMIN_LADDER_RP_MAX).max(ADMIN_LADDER_RP_MAX),
});

// NOTE: do NOT chain `.openapi()` here. This module is imported at app boot
// BEFORE the zod-openapi extension is applied, so `.openapi()` is undefined at
// runtime and crashes the server on startup (healthcheck fails → rollback).
// The "at least one of xp/rp" rule is enforced by the `.refine()` below; the
// OpenAPI doc note lives in the endpoint registration (users.openapi.ts).
// A game rank is an Elo: the floor is the formula's (nobody is rated below it), the ceiling keeps a typo off the board.
const gameRankAdjustmentSchema = z.object({
  mode: z.enum(['set', 'delta']),
  value: z.number().int().min(-10_000).max(10_000),
});

export const adminSetProgressionBodySchema = z
  .object({
    xp: xpAdjustmentSchema.optional(),
    // The old Kickoff ladder (ranked_profiles): still what the mobile app shows.
    rp: progressionAdjustmentSchema.optional(),
    // This season's rank in a main ranked game: what the web leaderboards and matchmaking use.
    gameRanks: z.object({
      kickoff: gameRankAdjustmentSchema.optional(),
      tic_tac_toe: gameRankAdjustmentSchema.optional(),
      auction: gameRankAdjustmentSchema.optional(),
    }).optional(),
    reason: z.string().min(3).max(200),
    // When true (default), send the user an in-app notification about the change.
    notify: z.boolean().optional().default(true),
  })
  .refine((body) => body.xp !== undefined || body.rp !== undefined
    || (body.gameRanks !== undefined && Object.values(body.gameRanks).some((v) => v !== undefined)), {
    message: 'At least one of xp, rp or gameRanks must be provided',
  });

export type AdminSetProgressionBody = z.infer<typeof adminSetProgressionBodySchema>;

/**
 * Admin: response after a progression adjustment — the new absolute values plus
 * recomputed level/tier so the client can refresh its row without a re-fetch.
 */
export const adminProgressionResultSchema = z.object({
  userId: z.string().uuid(),
  total_xp: z.number().int().nonnegative(),
  level: z.number().int().positive(),
  rp: z.number().int().nullable(),
  tier: z.string().nullable(),
  game_ranks: z.object({
    kickoff: adminGameRankSchema,
    tic_tac_toe: adminGameRankSchema,
    auction: adminGameRankSchema,
  }).nullable(),
});

export type AdminProgressionResult = z.infer<typeof adminProgressionResultSchema>;
