import { Router } from 'express';
import { z } from 'zod';
import { AuthorizationError } from '../../core/errors.js';
import { hqService, requireFounder } from '../../modules/hq/hq.service.js';
import { dailyTypes } from '../../modules/harness/harness.daily-types.js';
import { contentDayParamSchema } from '../../modules/harness/harness.schemas.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/require-role.js';
import { validate } from '../middleware/validate.js';

// Admin-only: the Daily questions maker in HQ. What it put in the game or in the partner games can be taken out in one step.
const router = Router();
router.use(authMiddleware, requireRole('admin'));

export const undoSchema = z.object({
  /** These questions, or a day's (in Georgia), or everything it ever published: one of the three. */
  ids: z.array(z.string().uuid()).min(1).max(500).optional(),
  day: contentDayParamSchema.shape.day.optional(),
  all: z.literal(true).optional(),
  /** Only out of the partner games; they stay in the Daily Challenges. */
  partnerOnly: z.boolean().optional(),
}).strict().refine((b) => [b.ids, b.day, b.all].filter(Boolean).length === 1, { message: 'provide ids, a day or all, one of them' });

router.get('/', async (_req, res) => { res.json({ kinds: Object.fromEntries(await dailyTypes.byKind()) }); });
router.post('/undo', validate({ body: undoSchema }), async (req, res) => {
  const me = await hqService.actingMember(req.user?.id);
  if (me.kind !== 'human' || me.status !== 'active') throw new AuthorizationError('Only active team members can take questions out.');
  requireFounder(me, 'take questions out of the game');
  res.json(await dailyTypes.undo(req.validated.body as z.infer<typeof undoSchema>, me.name || req.user?.nickname || 'HQ'));
});

export const adminDailyTypesRoutes = router;
