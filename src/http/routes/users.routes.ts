import { Router } from 'express';
import { validate } from '../middleware/validate.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/require-role.js';
import { config } from '../../core/config.js';
import { usersController, updateProfileSchema, userIdParamSchema, userSearchQuerySchema, nicknameParamSchema } from '../../modules/users/index.js';
import { eventAwardsController, awardIdParamSchema } from '../../modules/event-awards/event-awards.controller.js';
import { recapSeenBodySchema, seasonAwardsController, seasonParamSchema } from '../../modules/season-awards/season-awards.api.js';
import { collectionFor, collectionQuerySchema, playStatsResponse, type CollectionQuery } from '../../modules/profile-items/profile-collection.service.js';
import { accountKindsBodySchema, accountKindViewersOnly, postAccountKinds } from '../../modules/users/account-kinds.js';

const router = Router();

// All users routes require authentication
router.use(authMiddleware);

/**
 * GET /api/v1/users/search?q=
 * Search users by nickname.
 */
router.get(
  '/search',
  validate({ query: userSearchQuerySchema }),
  usersController.searchUsers
);

/**
 * GET /api/v1/users/by-nickname/:nickname
 * Resolve a nickname to a user id (profile URLs use nicknames).
 */
router.get(
  '/by-nickname/:nickname',
  validate({ params: nicknameParamSchema }),
  usersController.resolveNickname
);

/**
 * GET /api/v1/users/me
 * Get current user profile.
 */
router.get('/me', usersController.getMe);

/**
 * GET /api/v1/users/me/achievements
 * Get current user achievements.
 */
router.get('/me/achievements', usersController.getMyAchievements);

/**
 * GET /api/v1/users/me/event-awards
 * Event podium awards for the current user (seen flag drives the one-time
 * unlock ceremony on login).
 */
router.get('/me/event-awards', eventAwardsController.getMyAwards);

/**
 * POST /api/v1/users/me/event-awards/:awardId/seen
 * Acknowledge the unlock ceremony so it never replays.
 */
router.post(
  '/me/event-awards/:awardId/seen',
  validate({ params: awardIdParamSchema }),
  eventAwardsController.markSeen
);

/**
 * GET /api/v1/users/me/season-recap
 * The caller's latest published season: story (while its window is open), rewards, team spot (one-time login recap).
 */
router.get('/me/season-recap', seasonAwardsController.myRecap);

/**
 * POST /api/v1/users/me/season-recap/:season/seen
 * Acknowledge the season recap (and its board trophies) so it never replays.
 */
router.post('/me/season-recap/:season/seen', validate({ params: seasonParamSchema, body: recapSeenBodySchema }), seasonAwardsController.markSeen);

/**
 * POST /api/v1/users/kinds
 * People or computer players, for the accounts in ACCOUNT_KIND_VIEWERS; not there for anybody else.
 */
router.post('/kinds', accountKindViewersOnly, validate({ body: accountKindsBodySchema }), postAccountKinds);

/**
 * PUT /api/v1/users/me
 * Update current user profile.
 */
router.put(
  '/me',
  validate({ body: updateProfileSchema }),
  usersController.updateMe
);

/**
 * POST /api/v1/users/me/complete-onboarding
 * Mark onboarding as complete.
 */
router.post('/me/complete-onboarding', usersController.completeOnboarding);

/**
 * POST /api/v1/users/me/reset-onboarding
 * Dev-only admin self-service: flip onboarding_complete back to false so the
 * onboarding flow can be re-tested. Only registered in non-prod envs and the
 * service additionally enforces NODE_ENV === 'local'.
 */
if (config.NODE_ENV === 'local') {
  router.post('/me/reset-onboarding', requireRole('admin'), usersController.resetOwnOnboarding);
}

/**
 * POST /api/v1/users/me/deletion
 * Schedule current user account for deletion after a 30-day grace period.
 */
router.post('/me/deletion', usersController.requestAccountDeletion);

/**
 * GET /api/v1/users/:userId/profile
 * Get public profile for a user.
 */
router.get(
  '/:userId/profile',
  validate({ params: userIdParamSchema }),
  usersController.getPublicProfile
);

/**
 * GET /api/v1/users/:userId/karma
 * A player's karma colour; the score and a wait still running only to the player themselves. `karma` is null while karma is off.
 */
router.get(
  '/:userId/karma',
  validate({ params: userIdParamSchema }),
  usersController.getKarma
);

/**
 * GET /api/v1/users/:userId/badges
 * A player's earned Season 3 badges (no progress, nothing locked) and cabinet tier.
 */
router.get(
  '/:userId/badges',
  validate({ params: userIdParamSchema }),
  usersController.getUserBadges
);

/**
 * GET /api/v1/users/:userId/achievements
 * Get public achievements for a user.
 */
router.get(
  '/:userId/achievements',
  validate({ params: userIdParamSchema }),
  usersController.getUserAchievements
);

/**
 * GET /api/v1/users/:userId/event-awards
 * Event podium awards for any visible user (profile achievement cards).
 */
router.get(
  '/:userId/season-honours',
  validate({ params: userIdParamSchema }),
  seasonAwardsController.honours
);

router.get(
  '/:userId/event-awards',
  validate({ params: userIdParamSchema }),
  eventAwardsController.getUserAwards
);

/**
 * GET /api/v1/users/:userId/collection?slot=&filter=all|rare|earned&scope=all|owned&offset=&limit=
 * Season 3: the catalogue of collectibles with what the player owns marked, when their Collection visibility lets the caller see it.
 */
router.get(
  '/:userId/collection',
  validate({ params: userIdParamSchema, query: collectionQuerySchema }),
  async (req, res) => {
    const { userId } = req.validated.params as { userId: string };
    // Per viewer (visibility, friendship, "you own it too"): never cached.
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(await collectionFor(req.user!.id, userId, req.validated.query as CollectionQuery));
  }
);

/**
 * GET /api/v1/users/:userId/play-stats
 * Season 3: hours played per game (lifetime, last two weeks), plays, wins, best tier, when their Stats visibility lets the caller see it.
 */
router.get(
  '/:userId/play-stats',
  validate({ params: userIdParamSchema }),
  async (req, res) => {
    const { userId } = req.validated.params as { userId: string };
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(await playStatsResponse(req.user!.id, userId));
  }
);

export const usersRoutes = router;
