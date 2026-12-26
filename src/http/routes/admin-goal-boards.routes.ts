import { Router } from 'express';
import { z } from 'zod';
import { AuthorizationError } from '../../core/errors.js';
import { hqService, requireFounder } from '../../modules/hq/hq.service.js';
import { goalBoards } from '../../modules/harness/harness.goal-boards.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/require-role.js';
import { validate } from '../middleware/validate.js';

// Admin-only: the Goal maker in HQ. The team looks at each drawn goal next to its clip and decides.
const router = Router();
router.use(authMiddleware, requireRole('admin'));

const idSchema = z.object({ id: z.string().uuid() });
export const decideSchema = z.object({ action: z.enum(['publish', 'again', 'refuse', 'bonus']), at: z.string().datetime(), note: z.string().trim().max(1000).optional() }).strict();

export const undoSchema = decideSchema.pick({ at: true });

/** Who is acting. Whatever changes what players get needs a founder. */
async function acting(userId: string | undefined, what: string, founder: boolean): Promise<string> {
  const me = await hqService.actingMember(userId);
  if (me.kind !== 'human' || me.status !== 'active') throw new AuthorizationError(`Only active team members can ${what}.`);
  if (founder) requireFounder(me, what);
  return me.name || 'HQ';
}

router.get('/', async (_req, res) => { res.json(await goalBoards.view()); });
router.post('/:id/decide', validate({ params: idSchema, body: decideSchema }), async (req, res) => {
  const [{ id }, body] = [req.validated.params as z.infer<typeof idSchema>, req.validated.body as z.infer<typeof decideSchema>];
  const inGame = body.action === 'publish' || body.action === 'bonus';
  const by = await acting(req.user?.id, inGame ? 'put goals in the game' : 'send goals back', inGame);
  res.json(await goalBoards.decide(id, body, by));
});
router.post('/:id/undo', validate({ params: idSchema, body: undoSchema }), async (req, res) => {
  const by = await acting(req.user?.id, 'take goals out of the game', true);
  res.json(await goalBoards.undo((req.validated.params as z.infer<typeof idSchema>).id, (req.validated.body as z.infer<typeof undoSchema>).at, by));
});

export const adminGoalBoardsRoutes = router;
