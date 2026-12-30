import { publicBadgesFor } from '../badges/badges.compose.js';
import { badgesMode, badgesVisible } from '../badges/badges.definitions.js';
import { cabinetHiddenFrom } from '../profile-items/profile-collection.service.js';
import { assertCapability } from './capabilities.js';
import type { Request, Response } from 'express';
import { usersService } from './users.service.js';
import { usersRepo } from './users.repo.js';
import { NotFoundError } from '../../core/errors.js';
import { achievementsService } from '../achievements/index.js';
import { config } from '../../core/config.js';
import { toAccountDeletionResponse, toAchievementsResponse, toUserResponse, toPublicProfileResponse, type AdminBanUserBody, type AdminSetProgressionBody, type AdminUsersListQuery, type UpdateProfileRequest, type UserIdParam, type UserSearchQuery } from './users.schemas.js';
import { maybeIdentifyUserProfile } from '../../core/analytics.js';
import { logger } from '../../core/logger.js';
import { seesAccountKinds } from './account-kinds.js';
import { karmaOn, karmaService } from '../karma/karma.service.js';

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: config.NODE_ENV === 'prod',
  sameSite: (config.NODE_ENV === 'prod' ? 'none' : 'lax') as
    | 'lax'
    | 'strict'
    | 'none',
  path: '/',
};

function clearAuthCookies(res: Response): void {
  res.clearCookie('qb_access_token', COOKIE_OPTIONS);
  res.clearCookie('qb_refresh_token', COOKIE_OPTIONS);
}

/**
 * Users controller.
 * Translates HTTP ↔ Service calls. NO business logic.
 * Controllers read ONLY req.validated.* (never req.body directly).
 */
export const usersController = {
  /**
   * GET /api/v1/users/me
   * Get current user profile.
   */
  async getMe(req: Request, res: Response): Promise<void> {
    // Reload from the database so response fields like progression are not stale
    // when req.user came from the auth middleware cache earlier in the request lifecycle.
    const user = await usersService.getById(req.user!.id);
    // Backfill PostHog identity for already-authenticated sessions that never hit
    // a fresh sign-in identify (session restore). Deduped (Redis) to once per user
    // per day and fire-and-forget — must never affect or delay the /me response.
    void maybeIdentifyUserProfile(user).catch((error) => {
      logger.warn({ error, userId: user.id }, 'maybeIdentifyUserProfile failed');
    });
    const nicknameQuota = await usersService.getNicknameQuotaForResponse(user.id);
    // (Named only to an account that may ask: nobody else's answer carries the word.)
    res.json({ ...toUserResponse(user, nicknameQuota), ...(seesAccountKinds(user.id) ? { account_kinds: true } : {}) });
  },

  /**
   * PUT /api/v1/users/me
   * Update current user profile.
   */
  async updateMe(req: Request, res: Response): Promise<void> {
    assertCapability(req.user!, 'profileEdit');
    const userId = req.user!.id;
    const data = req.validated.body as UpdateProfileRequest;

    const updatedUser = await usersService.updateProfile(userId, {
      nickname: data.nickname,
      country: data.country,
      avatarUrl: data.avatar_url,
      avatarCustomization: data.avatar_customization,
      favoriteClub: data.favorite_club,
      preferredLanguage: data.preferred_language,
    }, {
      requesterRole: req.user!.role,
    });

    const nicknameQuota = await usersService.getNicknameQuotaForResponse(userId);
    res.json(toUserResponse(updatedUser, nicknameQuota));
  },

  /**
   * GET /api/v1/users/:userId/profile
   * Get public profile for a user.
   */
  async getPublicProfile(req: Request, res: Response): Promise<void> {
    const { userId } = req.validated.params as UserIdParam;
    const profile = await usersService.getPublicProfile(userId, req.user!.id);
    res.json(toPublicProfileResponse(profile));
  },

  async resolveNickname(req: Request, res: Response): Promise<void> {
    const { nickname } = req.validated.params as { nickname: string };
    const user = await usersRepo.findClaimableByNickname(nickname);
    if (!user) throw new NotFoundError('No user with that nickname');
    res.json({ user_id: user.id, nickname: user.nickname });
  },

  async getMyAchievements(req: Request, res: Response): Promise<void> {
    const achievements = await achievementsService.listForUser(req.user!.id);
    res.json(toAchievementsResponse(achievements));
  },

  async getKarma(req: Request, res: Response): Promise<void> {
    const { userId } = req.validated.params as UserIdParam;
    const karma = karmaOn() ? (await karmaService.of([userId])).get(userId)! : null;
    res.json({ karma: karma && userId !== req.user!.id ? { band: karma.band } : karma });
  },

  async getUserBadges(req: Request, res: Response): Promise<void> {
    const { userId } = req.validated.params as UserIdParam;
    // Badges off: this Season 3 route does not exist (no read). Shadow: nothing is on show yet (no read either).
    if (badgesMode() === 'off') throw new NotFoundError('Not found');
    if (!badgesVisible()) {
      res.json({ badges: [], tier: { grade: 0, count: 0 } });
      return;
    }
    await usersService.assertPublicUserVisible(userId);
    const target = await usersRepo.getById(userId);
    // Banned players and bots show no honours (a persistent bot keeps its legacy record, never on show).
    if (target?.is_banned || target?.is_ai) {
      res.json({ badges: [], tier: { grade: 0, count: 0 } });
      return;
    }
    const all = await publicBadgesFor(userId);
    // Season 3 profile: a Collection kept to friends / the owner hides the cabinet too (the pins stay public).
    const hidden = await cabinetHiddenFrom(req.user!.id, userId);
    res.json(hidden ? { badges: all.badges.filter((b) => hidden.pins.includes(b.ref)), tier: { grade: 0, count: 0 } } : all);
  },

  async getUserAchievements(req: Request, res: Response): Promise<void> {
    const { userId } = req.validated.params as UserIdParam;
    await usersService.assertPublicUserVisible(userId);
    const achievements = await achievementsService.listForUser(userId);
    res.json(toAchievementsResponse(achievements));
  },

  /**
   * GET /api/v1/users/search?q=
   * Search users by nickname.
   */
  async searchUsers(req: Request, res: Response): Promise<void> {
    const { q } = req.validated.query as UserSearchQuery;
    const requesterId = req.user!.id;
    const results = await usersService.searchByNickname(q, requesterId);
    res.json({ results });
  },

  /**
   * POST /api/v1/users/me/complete-onboarding
   * Mark onboarding as complete.
   */
  async completeOnboarding(req: Request, res: Response): Promise<void> {
    const userId = req.user!.id;

    const updatedUser = await usersService.completeOnboarding(userId);

    res.json(toUserResponse(updatedUser));
  },

  /**
   * POST /api/v1/users/me/deletion
   * Schedule current user account for deletion after a 30-day grace period.
   */
  async requestAccountDeletion(req: Request, res: Response): Promise<void> {
    const result = await usersService.requestAccountDeletion(req.user!.id);
    clearAuthCookies(res);
    res.json(toAccountDeletionResponse(result));
  },

  /**
   * POST /api/v1/admin/users/:userId/deletion/restore
   * Restore a user account while it is still inside the deletion grace period.
   */
  async restorePendingDeletion(req: Request, res: Response): Promise<void> {
    const { userId } = req.validated.params as UserIdParam;
    const user = await usersService.restorePendingDeletion(userId);
    res.json(toUserResponse(user));
  },

  /**
   * POST /api/v1/admin/users/:userId/ban
   * Admin: soft-ban an account (blocks login, zeroes RP, keeps all history).
   */
  async banUser(req: Request, res: Response): Promise<void> {
    const { userId } = req.validated.params as UserIdParam;
    const body = req.validated.body as AdminBanUserBody;
    const user = await usersService.banUser(userId, {
      reason: body.reason ?? null,
      zeroRp: body.zeroRp,
      actorId: req.user!.id,
    });
    res.json(toUserResponse(user));
  },

  /**
   * POST /api/v1/admin/users/:userId/unban
   * Admin: lift a ban and restore snapshotted RP.
   */
  async unbanUser(req: Request, res: Response): Promise<void> {
    const { userId } = req.validated.params as UserIdParam;
    const user = await usersService.unbanUser(userId, { actorId: req.user!.id });
    res.json(toUserResponse(user));
  },

  /**
   * GET /api/v1/admin/users
   * Admin: paginated, searchable list of users with progression, RP and wallet.
   */
  async listUsers(req: Request, res: Response): Promise<void> {
    const query = req.validated.query as AdminUsersListQuery;
    const result = await usersService.listUsersForAdmin(query);
    res.json(result);
  },

  /**
   * GET /api/v1/admin/stats/user-total
   * Admin: guest-inclusive user total for the CMS dashboard. Read-only.
   */
  async userTotal(_req: Request, res: Response): Promise<void> {
    const result = await usersService.getUserTotalForAdmin();
    res.json(result);
  },

  /**
   * PATCH /api/v1/admin/users/:userId/progression
   * Admin: set or grant a user's XP and/or RP.
   */
  async adminSetProgression(req: Request, res: Response): Promise<void> {
    const { userId } = req.validated.params as UserIdParam;
    const body = req.validated.body as AdminSetProgressionBody;
    const result = await usersService.adminSetProgression(userId, body, {
      actorId: req.user!.id,
    });
    res.json(result);
  },

  /**
   * POST /api/v1/users/me/reset-onboarding
   * Dev-only: reset the caller's onboarding flag so the flow can be re-triggered
   * for testing. Requires admin role AND NODE_ENV === 'local'.
   */
  async resetOwnOnboarding(req: Request, res: Response): Promise<void> {
    const userId = req.user!.id;
    const user = await usersService.resetOnboarding(userId);
    res.json(toUserResponse(user));
  },
};
