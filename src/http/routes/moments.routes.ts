import { Router } from 'express';
import { momentPickBodySchema, momentsService, type MomentPickBody } from '../../modules/moments/moments.service.js';
import { assertCapability } from '../../modules/users/capabilities.js';
import { authMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';

const router = Router();

router.use(authMiddleware);

/** The caller's celebrations for the moments of the ranked games: owned and equipped. */
router.get('/', async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ moments: await momentsService.getSlots(req.user!.id) });
});

/** Equip one for a moment: { moment, pick } (null: everything owned for it takes turns). */
router.put('/', validate({ body: momentPickBodySchema }), async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ moments: await momentsService.setPick(req.user!.id, req.validated.body as MomentPickBody) });
});

export { router as momentsRoutes };
