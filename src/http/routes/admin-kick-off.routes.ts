import { Router, type Request } from 'express';
import { z } from 'zod';
import { AuthorizationError } from '../../core/errors.js';
import { hqService, requireFounder } from '../../modules/hq/hq.service.js';
import { contentCare } from '../../modules/harness/harness.content-care.js';
import { contentWriter } from '../../modules/harness/harness.content-writer.js';
import { rankedRunway, writeRequestBodySchema, writeRequestParamSchema } from '../../modules/harness/harness.ranked-runway.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/require-role.js';
import { validate } from '../middleware/validate.js';
import { kickOffCategoryParamSchema, kickOffHqController, kickOffItemBodySchema, kickOffItemParamSchema } from '../../modules/room/games/zone-match/zone-match.hq.js';

// Admin-only: Kick Off in HQ (its categories, every question with its answer, and switching a wrong one off).
const router = Router();
router.use(authMiddleware, requireRole('admin'));

/** Changes are for active team members (as in the harness); switching a daily job on or off is the founder's. */
async function hqMember(req: Request, what: string, founder = false): Promise<string> {
  const me = await hqService.actingMember(req.user?.id);
  if (me.kind !== 'human' || me.status !== 'active') throw new AuthorizationError(`Only active team members can ${what}.`);
  if (founder) requireFounder(me, what);
  return me.name || req.user?.nickname || 'HQ';
}

router.get('/', kickOffHqController.overview);
const careBodySchema = z.object({ on: z.boolean() }).strict();
// The daily check: whether it is on, its last rounds, and every change day by day.
router.get('/care', async (_req, res) => { res.json(await contentCare.status()); });
router.put('/care', validate({ body: careBodySchema }), async (req, res) => {
  const by = await hqMember(req, 'switch the daily check on or off', true);
  res.json(await contentCare.switchOn((req.validated.body as z.infer<typeof careBodySchema>).on, by));
});
// The ranked games' Runway, and asking the writer for more Kick Off questions.
router.get('/runway', async (_req, res) => { res.json({ ...(await rankedRunway.get()), writer: await contentWriter.status() }); });
router.post('/write', validate({ body: writeRequestBodySchema }), async (req, res) => {
  const by = await hqMember(req, 'order questions');
  res.status(201).json(await rankedRunway.ask(req.validated.body as z.infer<typeof writeRequestBodySchema>, by));
});
router.delete('/write/:id', validate({ params: writeRequestParamSchema }), async (req, res) => {
  await hqMember(req, 'cancel orders');
  res.json(await rankedRunway.cancel((req.validated.params as { id: string }).id));
});
// The daily writer: whether it asks for new questions every day.
router.put('/write/daily', validate({ body: careBodySchema }), async (req, res) => {
  const by = await hqMember(req, 'switch the daily writer on or off', true);
  res.json(await contentWriter.switchOn((req.validated.body as z.infer<typeof careBodySchema>).on, by));
});
router.get('/categories/:id', validate({ params: kickOffCategoryParamSchema }), kickOffHqController.category);
router.put('/items/:id', validate({ params: kickOffItemParamSchema, body: kickOffItemBodySchema }), async (req, res) => {
  req.user = req.user && { ...req.user, nickname: await hqMember(req, 'switch questions on or off') };
  await kickOffHqController.setEnabled(req, res);
});

export const adminKickOffRoutes = router;
