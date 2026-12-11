import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { categoryStatsRepo } from '../../modules/room/room.category-stats.js';
import { validate } from '../middleware/validate.js';
import { assertCapability } from '../../modules/users/capabilities.js';
import { storeService } from '../../modules/store/store.service.js';
import { zoneItemsService, zoneLoadoutBodySchema, zoneQuoteParamsSchema, type ZoneLoadoutBody } from '../../modules/zone-items/zone-items.service.js';

const router = Router();

router.use(authMiddleware);

/** The caller's own Quiz Match counts per category ({ [categoryId]: { answered, correct } }); never a question. */
router.get('/categories/me', async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await categoryStatsRepo.forUser(req.user!.id, 'zone_match'));
});

/** The caller's Quiz Match items: helpline counts, owned cosmetics, what's equipped (grants the starter gift once). */
router.get('/locker', async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await zoneItemsService.getLocker(req.user!.id));
});

/** Equip cosmetics: { celebration?, ball?, tifo? } (null = the free default). Returns the locker. */
router.put('/loadout', validate({ body: zoneLoadoutBodySchema }), async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await zoneItemsService.setLoadout(req.user!.id, req.validated.body as ZoneLoadoutBody));
});

/** What a game item costs this account now (a bundle: 25 % off the items not owned yet). */
router.get('/quote/:slug', validate({ params: zoneQuoteParamsSchema }), async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await storeService.quoteGameItem(req.user!.id, (req.validated.params as { slug: string }).slug));
});

export { router as zoneMatchRoutes };
