import { Router } from 'express';
import { authMiddleware, optionalAuthMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { auctionLeaderboardController } from '../../modules/auction/auction-leaderboard.controller.js';
import {
  auctionLeaderboardQuerySchema,
  auctionUserRankQuerySchema,
} from '../../modules/auction/auction-leaderboard.schemas.js';

import { auction2ContentRepo } from '../../modules/auction/v2/auction2-content.repo.js';

const router = Router();

/**
 * GET /api/v1/auction/leaderboard?scope=global|country&limit=50&offset=0
 * Auction leaderboard entries sorted by Auction Points descending. Readable
 * without an account; the country scope needs a session.
 */
router.get(
  '/leaderboard',
  optionalAuthMiddleware,
  validate({ query: auctionLeaderboardQuerySchema }),
  auctionLeaderboardController.getLeaderboard
);

/**
 * GET /api/v1/auction/photo-credits
 * Who took each footballer's picture and under which licence. Public: the
 * licences ask for the credit to be shown to anyone who sees the picture.
 */
router.get('/photo-credits', async (_req, res, next) => {
  try {
    const credits = await auction2ContentRepo.listPhotoCredits();
    // Only a real list may be cached. An error, or the empty answer of a database the photos have not
    // reached yet, must not be served for an hour after things are right again.
    if (credits.length > 0) res.set('Cache-Control', 'public, max-age=3600');
    res.json({ credits });
  } catch (error) {
    next(error);
  }
});

router.use(authMiddleware);

/**
 * GET /api/v1/auction/leaderboard/me?scope=global|country
 * The authenticated user's auction rank; null when they have no AP yet.
 */
router.get(
  '/leaderboard/me',
  validate({ query: auctionUserRankQuerySchema }),
  auctionLeaderboardController.getUserRank
);

export const auctionRoutes = router;
