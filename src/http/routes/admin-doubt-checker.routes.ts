import { Router } from 'express';
import type { z } from 'zod';
import { AuthorizationError } from '../../core/errors.js';
import { hqService } from '../../modules/hq/hq.service.js';
import { decideDoubtBodySchema, doubtChecker, doubtParamSchema, type DecideDoubt } from '../../modules/harness/harness.doubts.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/require-role.js';
import { validate } from '../middleware/validate.js';

// Admin-only: the Doubt Checker in HQ (what two AIs look up, what they changed, what waits for a person). Its switch is a policy like the others.
const router = Router();
router.use(authMiddleware, requireRole('admin'));

router.get('/', async (_req, res) => { res.json(await doubtChecker.status()); });
router.put('/:id/decision', validate({ params: doubtParamSchema, body: decideDoubtBodySchema }), async (req, res) => {
  const me = await hqService.actingMember(req.user?.id);
  if (me.kind !== 'human' || me.status !== 'active') throw new AuthorizationError('Only active team members can settle a doubt.');
  res.json(await doubtChecker.decide((req.validated.params as z.infer<typeof doubtParamSchema>).id, req.validated.body as DecideDoubt, me.name || req.user?.nickname || 'HQ'));
});

export const adminDoubtCheckerRoutes = router;
