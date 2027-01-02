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
import { AUCTION2_FRIENDLY_BUDGETS_M, AUCTION2_FRIENDLY_CLOCKS_S, auction2FriendlyTableOf } from '../../modules/auction/v2/auction2.friendly.js';
import { AUCTION2_FRIENDLY_MAX_SEATS } from '../../modules/auction/v2/auction2.packs.js';
import { auction2RecordService } from '../../modules/auction/v2/auction2.record.js';
import { config } from '../../core/config.js';
import { NotFoundError } from '../../core/errors.js';
import { auctionPackCatalogue, isFreeAuctionPack, usableAuctionPacks } from '../../modules/auction/v2/auction2.pack-access.js';
import { realMoneyService } from '../../modules/store/real-money.service.js';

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
    const untouched = auction2FriendlyTableOf(null);
    const [packs, catalogue] = await Promise.all([auction2ContentService.listFriendlyPacks(), auctionPackCatalogue()]);
    const listed = new Set(packs.map(({ pack }) => pack.slug));
    // The bundle is offered only while every pack it promises can be played (checkout sells it on the same rule).
    const bundleWhole = catalogue.bundle !== null && catalogue.bundle.packs.length > 1 && catalogue.bundle.packs.every((slug) => listed.has(slug));
    // The same for everyone, and now asked before every ranked match too (the pack draw's reel): a minute in the
    // browser spares a repeat per match. Only a real list: an empty one must not outlive whatever emptied it.
    if (packs.length > 0) res.set('Cache-Control', 'public, max-age=60');
    res.json({
      enabled: true,
      packs: packs.map(({ pack, counts, maxSeats, cover }) => {
        const price = catalogue.singles.get(pack.slug);
        return {
          slug: pack.slug,
          title: pack.title,
          cards: counts.GK + counts.DEF + counts.MID + counts.FWD,
          maxPlayers: maxSeats,
          // Any table can settle on it by blocking: a pack kept out of the rotation, or for some countries, may not come up.
          inDraft: pack.inRankedRotation && pack.audienceCountries.length === 0 && pack.audienceLanguages.length === 0,
          // A paid pack nothing sells right now stays paid (locked, no price): pack-access fails closed.
          paid: !isFreeAuctionPack(pack.slug),
          priceCents: price?.priceCents ?? null,
          productSlug: price?.productSlug ?? null,
          cover,
        };
      }),
      bundle: catalogue.bundle && bundleWhole
        ? { productSlug: catalogue.bundle.productSlug, priceCents: catalogue.bundle.priceCents, packs: catalogue.bundle.packs }
        : null,
      budgets: AUCTION2_FRIENDLY_BUDGETS_M,
      clocks: AUCTION2_FRIENDLY_CLOCKS_S,
      // What a room nobody touched plays: the ranked rules. `draft`: with no pack chosen, the table blocks packs in turns.
      defaults: {
        budget: untouched.startingBudget / 1_000_000, clock: untouched.bidClockMs / 1000, managers: untouched.managers,
        silent: untouched.silentAuction, transfers: untouched.transfers, draft: true,
      },
      maxPlayers: AUCTION2_FRIENDLY_MAX_SEATS,
    });
  } catch (error) {
    next(error);
  }
});

router.use(authMiddleware);

/**
 * GET /api/v1/auction/record/me
 * The member's ranked record: matches, titles, the average of his squads, and the best squad he has built.
 */
router.get('/record/me', async (req, res, next) => {
  try {
    res.json(await auction2RecordService.get(req.user!.id));
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/v1/auction/packs/mine
 * The paid Auction packs this account holds, and each pack or bundle still on sale to it (with the quote checkout takes).
 */
router.get('/packs/mine', async (req, res, next) => {
  try {
    res.json(await realMoneyService.listAuctionPackOffers(req.user!.id));
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/v1/auction/packs/:slug/preview
 * Five headline cards of a pack this account may play, for its opening. Ratings are shown: the buyer holds the pack.
 */
router.get('/packs/:slug/preview', async (req, res, next) => {
  try {
    const slug = String(req.params.slug);
    if (!/^[a-z0-9-]{1,32}$/.test(slug)) throw new NotFoundError('Pack not found');
    if (!(await usableAuctionPacks(req.user!.id, req.user!.is_guest === true))(slug)) throw new NotFoundError('Pack not found');
    const cards = await auction2ContentService.previewPack(slug);
    if (!cards) throw new NotFoundError('Pack not found');
    res.json({
      cards: cards.map((card) => ({
        id: card.id,
        name: card.name,
        positionGroup: card.positionGroup,
        imageUrl: card.imageUrl ?? null,
        currentClub: card.currentClub ?? null,
        nationality: card.nationality ?? null,
        league: card.league ?? null,
        version: card.version ?? null,
        rating: card.rating,
        position: card.position ?? null,
        altPositions: card.altPositions ?? [],
      })),
    });
  } catch (error) {
    next(error);
  }
});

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
