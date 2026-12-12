import { Router } from 'express';
import { authMiddleware, optionalAuthMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { auctionLeaderboardController } from '../../modules/auction/auction-leaderboard.controller.js';
import {
  auctionLeaderboardQuerySchema,
  auctionUserRankQuerySchema,
} from '../../modules/auction/auction-leaderboard.schemas.js';

import { auction2ContentRepo } from '../../modules/auction/v2/auction2-content.repo.js';
import { auction2ContentService } from '../../modules/auction/v2/auction2-content.service.js';
import { AUCTION2_FRIENDLY_BUDGETS_M, AUCTION2_FRIENDLY_CLOCKS_S } from '../../modules/auction/v2/auction2.friendly.js';
import { AUCTION2_BID_CLOCK_MS, AUCTION2_STARTING_BUDGET } from '../../modules/auction/v2/auction2.constants.js';
import { AUCTION2_FRIENDLY_MAX_SEATS } from '../../modules/auction/v2/auction2.packs.js';
import { config } from '../../core/config.js';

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

/**
 * GET /api/v1/auction/friendly-options
 * What the host of a friendly auction room can choose: the packs (each with the largest table it can seat) and
 * the settings on offer. Public: a guest may host an auction room, and nothing here is private. `enabled: false` while the legacy auction is the one a room plays: it has nothing to set.
 */
router.get('/friendly-options', async (_req, res, next) => {
  try {
    if (!config.AUCTION_V2_ENABLED) {
      res.json({ enabled: false, packs: [], budgets: [], clocks: [], maxPlayers: 0 });
      return;
    }
    const packs = await auction2ContentService.listFriendlyPacks();
    res.json({
      enabled: true,
      packs: packs.map(({ pack, counts, maxSeats }) => ({
        slug: pack.slug,
        title: pack.title,
        cards: counts.GK + counts.DEF + counts.MID + counts.FWD,
        maxPlayers: maxSeats,
      })),
      budgets: AUCTION2_FRIENDLY_BUDGETS_M,
      clocks: AUCTION2_FRIENDLY_CLOCKS_S,
      defaults: { budget: AUCTION2_STARTING_BUDGET / 1_000_000, clock: AUCTION2_BID_CLOCK_MS / 1000, managers: true },
      maxPlayers: AUCTION2_FRIENDLY_MAX_SEATS,
    });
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
