import { Router } from 'express';
import { validate } from '../middleware/validate.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/require-role.js';
import {
  auctionCardIdParamSchema,
  auctionController,
  listAuctionCardsQuerySchema,
  updateAuctionCardSchema,
  updateAuctionCardStatusSchema,
} from '../../modules/auction/index.js';

import {
  auction2AdminController,
  auction2CategoryIdParamSchema,
  auction2PlayerIdParamSchema,
  auction2SeasonIdParamSchema,
  createAuction2CategorySchema,
  listAuction2RatingsQuerySchema,
  previewAuction2CategorySchema,
  updateAuction2CategorySchema,
  updateAuction2RatingSchema,
} from '../../modules/auction/v2/auction2-admin.js';

import {
  addAuction2PackCardsSchema,
  auction2PackCardParamSchema,
  auction2PackIdParamSchema,
  auction2PacksAdminController,
  createAuction2PackSchema,
  listAuction2PackPlayersQuerySchema,
  updateAuction2PackCardSchema,
  updateAuction2PackPlayerSchema,
  updateAuction2PackSchema,
} from '../../modules/auction/v2/auction2-packs-admin.js';

const router = Router();

router.use(authMiddleware, requireRole('admin'));

router.get(
  '/cards',
  validate({ query: listAuctionCardsQuerySchema }),
  auctionController.listCards
);

router.get(
  '/cards/:id',
  validate({ params: auctionCardIdParamSchema }),
  auctionController.getCardById
);

router.patch(
  '/cards/:id',
  validate({ params: auctionCardIdParamSchema, body: updateAuctionCardSchema }),
  auctionController.updateCard
);

router.patch(
  '/cards/:id/status',
  validate({ params: auctionCardIdParamSchema, body: updateAuctionCardStatusSchema }),
  auctionController.updateStatus
);

// ── Auction 2.0: ratings and categories ──────────────────────────────────────

router.get('/v2/ratings', validate({ query: listAuction2RatingsQuerySchema }), auction2AdminController.listRatings);
router.get('/v2/ratings/:id', validate({ params: auction2PlayerIdParamSchema }), auction2AdminController.getPlayerRatings);
router.patch(
  '/v2/ratings/:id',
  validate({ params: auction2PlayerIdParamSchema, body: updateAuction2RatingSchema }),
  auction2AdminController.updateRating
);
router.patch(
  '/v2/season-ratings/:id',
  validate({ params: auction2SeasonIdParamSchema, body: updateAuction2RatingSchema }),
  auction2AdminController.updateSeasonRating
);

router.get('/v2/categories', auction2AdminController.listCategories);
router.post('/v2/categories', validate({ body: createAuction2CategorySchema }), auction2AdminController.createCategory);
router.post('/v2/categories/preview', validate({ body: previewAuction2CategorySchema }), auction2AdminController.previewCategory);
router.get('/v2/categories/options', auction2AdminController.categoryOptions);
router.get('/v2/categories/:id', validate({ params: auction2CategoryIdParamSchema }), auction2AdminController.getCategory);
router.patch(
  '/v2/categories/:id',
  validate({ params: auction2CategoryIdParamSchema, body: updateAuction2CategorySchema }),
  auction2AdminController.updateCategory
);

// ── Auction 2.0: packs, and what a footballer needs to be a card (exact position, picture) ──

router.get('/v2/packs', auction2PacksAdminController.listPacks);
router.post('/v2/packs', validate({ body: createAuction2PackSchema }), auction2PacksAdminController.createPack);
router.get('/v2/packs/:id', validate({ params: auction2PackIdParamSchema }), auction2PacksAdminController.getPack);
router.patch(
  '/v2/packs/:id',
  validate({ params: auction2PackIdParamSchema, body: updateAuction2PackSchema }),
  auction2PacksAdminController.updatePack
);
router.post(
  '/v2/packs/:id/cards',
  validate({ params: auction2PackIdParamSchema, body: addAuction2PackCardsSchema }),
  auction2PacksAdminController.addCards
);
router.patch(
  '/v2/packs/:id/cards/:playerId',
  validate({ params: auction2PackCardParamSchema, body: updateAuction2PackCardSchema }),
  auction2PacksAdminController.updateCard
);
router.delete(
  '/v2/packs/:id/cards/:playerId',
  validate({ params: auction2PackCardParamSchema }),
  auction2PacksAdminController.removeCard
);
router.get('/v2/pack-players', validate({ query: listAuction2PackPlayersQuerySchema }), auction2PacksAdminController.listPlayers);
router.patch(
  '/v2/pack-players/:id',
  validate({ params: auction2PlayerIdParamSchema, body: updateAuction2PackPlayerSchema }),
  auction2PacksAdminController.updatePlayer
);

export const adminAuctionRoutes = router;
