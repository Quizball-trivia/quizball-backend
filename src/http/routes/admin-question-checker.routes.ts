import { Router, type Request } from 'express';
import { z } from 'zod';
import { AuthorizationError } from '../../core/errors.js';
import { hqService, requireFounder } from '../../modules/hq/hq.service.js';
import { questionChecker } from '../../modules/harness/harness.question-checker.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/require-role.js';
import { validate } from '../middleware/validate.js';

// Admin-only: the Question Checker in HQ (how far it is, what it took off, what waits for a person).
const router = Router();
router.use(authMiddleware, requireRole('admin'));

async function member(req: Request, what: string, founder = false): Promise<string> {
  const me = await hqService.actingMember(req.user?.id);
  if (me.kind !== 'human' || me.status !== 'active') throw new AuthorizationError(`Only active team members can ${what}.`);
  if (founder) requireFounder(me, what);
  return me.name || req.user?.nickname || 'HQ';
}

const onSchema = z.object({ on: z.boolean() }).strict();
const itemSchema = z.object({ id: z.string().uuid() }).strict();
router.get('/', async (_req, res) => { res.json(await questionChecker.status()); });
router.put('/', validate({ body: onSchema }), async (req, res) => {
  const by = await member(req, 'switch the Question Checker on or off', true);
  res.json(await questionChecker.switchOn((req.validated.body as z.infer<typeof onSchema>).on, by));
});
router.post('/questions/:id/back', validate({ params: itemSchema }), async (req, res) => {
  const by = await member(req, 'put questions back');
  res.json(await questionChecker.putBack((req.validated.params as z.infer<typeof itemSchema>).id, by));
});

export const adminQuestionCheckerRoutes = router;
