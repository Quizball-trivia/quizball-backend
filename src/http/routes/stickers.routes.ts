import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { authMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { assertCapability } from '../../modules/users/capabilities.js';
import { crateRequestCountry } from '../../modules/store/crates.service.js';
import { stickersOn, stickersService } from '../../modules/stickers/stickers.service.js';
import { PACK_OFFERS, type PackOfferId } from '../../modules/stickers/stickers.rules.js';
import { AppError, ErrorCode } from '../../core/errors.js';

const router = Router();
const gate: RequestHandler = (_req, _res, next) => next(stickersOn() ? undefined : new AppError('Stickers are off', 404, ErrorCode.FEATURE_DISABLED));
router.use(gate, authMiddleware);

const uuid = z.string().uuid();
const requestId = z.string().uuid();
const packParams = z.object({ grantId: uuid }).strict();
const buyBody = z.object({ offer: z.enum(Object.keys(PACK_OFFERS) as [PackOfferId, ...PackOfferId[]]), requestId }).strict();
const swapBody = z.object({ stickerId: z.string().min(1).max(64), requestId }).strict();
const seenBody = z.object({ ids: z.array(uuid).min(1).max(50) }).strict();

/** The album: every sticker, what the member holds, unopened packs, spares, the Store offers and the odds. */
router.get('/me', async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await stickersService.album(req.user!.id));
});

/** Packs and loose stickers from the last 10 minutes not shown yet (after a result). */
router.get('/me/new', async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await stickersService.recentUnseen(req.user!.id));
});

router.post('/me/seen', validate({ body: seenBody }), async (req, res) => {
  assertCapability(req.user!, 'wallet');
  await stickersService.markSeen(req.user!.id, (req.validated.body as z.infer<typeof seenBody>).ids);
  res.status(204).end();
});

router.post('/packs/:grantId/open', validate({ params: packParams }), async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.json(await stickersService.openPack(req.user!.id, (req.validated.params as z.infer<typeof packParams>).grantId));
});

router.post('/buy', validate({ body: buyBody }), async (req, res) => {
  assertCapability(req.user!, 'wallet');
  const body = req.validated.body as z.infer<typeof buyBody>;
  res.json(await stickersService.buy(req.user!.id, body.offer, { requestId: body.requestId, requestCountry: () => crateRequestCountry(req) }));
});

router.post('/swap', validate({ body: swapBody }), async (req, res) => {
  assertCapability(req.user!, 'wallet');
  const body = req.validated.body as z.infer<typeof swapBody>;
  res.json(await stickersService.swap(req.user!.id, body.stickerId, body.requestId));
});

export { router as stickersRoutes };
