import { z } from 'zod';
import { avatarCustomizationSchema } from '../users/avatar-customization.js';
import { rankedTierSchema } from '../ranked/ranked.schemas.js';

export const partyRewardsParamsSchema = z.object({ matchId: z.string().uuid() });
export const partyRewardsResponseSchema = z.object({
  matchId: z.string().uuid(),
  status: z.enum(['pending', 'complete', 'failed', 'ineligible']),
  // Null means unconfirmed, not zero. Only a persisted XP ledger row supplies an amount.
  xpEarned: z.number().int().nonnegative().nullable(),
});
export type PartyRewardsResponse = z.infer<typeof partyRewardsResponseSchema>;

export const headToHeadQuerySchema = z.object({
  userA: z.string().uuid(),
  userB: z.string().uuid(),
}).refine(
  (data) => data.userA !== data.userB,
  {
    message: 'userA and userB must be different',
    path: ['userB'], // Point error to userB field
  }
);

export type HeadToHeadQuery = z.infer<typeof headToHeadQuerySchema>;

export const headToHeadResponseSchema = z.object({
  userAId: z.string().uuid(),
  userBId: z.string().uuid(),
  winsA: z.number().int(),
  winsB: z.number().int(),
  draws: z.number().int(),
  total: z.number().int(),
  lastPlayedAt: z.string().datetime().nullable(),
});

export type HeadToHeadResponse = z.infer<typeof headToHeadResponseSchema>;

export const recentMatchesQuerySchema = z.object({
  // Max is capped at 10 to match what the UI ever shows (mobile=5, web=10) and,
  // critically, to stay in lockstep with the AI-cleanup protection window
  // (cleanup_ai_users() recent_window). Cleanup deletes an AI opponent once it
  // ages out of every human's most-recent-N matches; if this endpoint could
  // return more than N, a deleted AI would render as a corrupted older match
  // (name lost, score → 0). Keep this max == that window.
  limit: z.coerce.number().int().min(1).max(10).optional().default(10),
  userId: z.string().uuid().optional(),
});

export const recentMatchResultSchema = z.enum(['win', 'loss', 'draw']);

export const winnerDecisionMethodSchema = z.enum(['goals', 'penalty_goals', 'total_points', 'total_points_fallback', 'forfeit', 'draw']);

export const recentMatchOpponentSchema = z.object({
  id: z.string().uuid().nullable(),
  username: z.string(),
  avatarUrl: z.string().url().nullable(),
  avatarCustomization: avatarCustomizationSchema.nullable(),
  isAi: z.boolean(),
  placement: z.number().int().nullable(),
});

/** The game a recent match was played in, by the web's card slug (Kick Off, Tic Tac Toe, Auction). */
export const recentMatchGameSchema = z.enum(['match', 'mini-football-grid', 'auction']);

export const recentMatchResponseSchema = z.object({
  matchId: z.string().uuid(),
  game: recentMatchGameSchema.default('match'),
  mode: z.enum(['friendly', 'ranked', 'auction']),
  competition: z.enum(['friendly', 'placement', 'ranked', 'auction']),
  status: z.enum(['completed', 'abandoned']),
  result: recentMatchResultSchema,
  endedAt: z.string().datetime().nullable(),
  playerScore: z.number().int().nonnegative(),
  opponentScore: z.number().int().nonnegative(),
  playerGoals: z.number().int().nonnegative(),
  playerPenaltyGoals: z.number().int().nonnegative(),
  opponentGoals: z.number().int().nonnegative(),
  opponentPenaltyGoals: z.number().int().nonnegative(),
  winnerDecisionMethod: winnerDecisionMethodSchema.nullable(),
  cancelledNoContest: z.boolean().default(false),
  rpDelta: z.number().int().nullable(),
  /** Auction: the Auction Points this match paid (queue only; null for a friend lobby or another game). */
  apDelta: z.number().int().nonnegative().nullable().default(null),
  placement: z.number().int().nullable(),
  playerCount: z.number().int().nonnegative().default(2),
  opponents: z.array(recentMatchOpponentSchema).default([]),
  opponent: z.object({
    id: z.string().uuid().nullable(),
    username: z.string(),
    avatarUrl: z.string().url().nullable(),
    avatarCustomization: avatarCustomizationSchema.nullable(),
    isAi: z.boolean(),
    tier: rankedTierSchema.nullable(),
  }),
});

export const recentMatchesResponseSchema = z.object({
  items: z.array(recentMatchResponseSchema),
});

/**
 * Statistics summary for a specific game mode.
 * @property winRate - Win rate as a percentage (0-100), with up to 2 decimal places
 */
export const modeStatsSummarySchema = z.object({
  gamesPlayed: z.number().int().nonnegative(),
  wins: z.number().int().nonnegative(),
  losses: z.number().int().nonnegative(),
  draws: z.number().int().nonnegative(),
  winRate: z.number().nonnegative().max(100),
});

export const rankedSeasonSplitSchema = z.object({
  current: modeStatsSummarySchema,
  previous: modeStatsSummarySchema,
  currentSeasonNumber: z.number().int().min(1),
  previousSeasonNumber: z.number().int().min(1).nullable(),
});

export const statsSummaryResponseSchema = z.object({
  overall: modeStatsSummarySchema,
  ranked: modeStatsSummarySchema,
  friendly: modeStatsSummarySchema,
  rankedSeasons: rankedSeasonSplitSchema,
});

export type RecentMatchesQuery = z.infer<typeof recentMatchesQuerySchema>;
export type RecentMatchResponse = z.infer<typeof recentMatchResponseSchema>;
export type RecentMatchesResponse = z.infer<typeof recentMatchesResponseSchema>;
export type ModeStatsSummary = z.infer<typeof modeStatsSummarySchema>;
export type StatsSummaryResponse = z.infer<typeof statsSummaryResponseSchema>;
