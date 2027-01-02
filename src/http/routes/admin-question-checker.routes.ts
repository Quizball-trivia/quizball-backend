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

router.post('/questions/:id/leave-out', validate({ params: itemSchema }), async (req, res) => {
  const by = await member(req, 'leave questions out');
  res.json(await questionChecker.leaveOut((req.validated.params as z.infer<typeof itemSchema>).id, by));
});

// By hand: what the window of a question asks before it offers the button, the button, and the undo of that very removal.
const outSchema = z.object({ version: z.string().max(120).optional() }).strict();
/** The question, or its copy as Kick Off's list names it. */
const seenSchema = z.object({ id: z.union([z.string().uuid(), z.string().regex(/^zq-[0-9a-f]{16}$/)]) }).strict();
const undoSchema = z.object({ removedAt: z.string().datetime() }).strict();
router.get('/questions/:id', validate({ params: seenSchema }), async (req, res) => {
  res.json(await questionChecker.byHand((req.validated.params as z.infer<typeof seenSchema>).id));
});
router.post('/questions/:id/out', validate({ params: itemSchema, body: outSchema }), async (req, res) => {
  const by = await member(req, 'take questions out');
  res.json(await questionChecker.takeOut((req.validated.params as z.infer<typeof itemSchema>).id, by, (req.validated.body as z.infer<typeof outSchema>).version));
});
router.post('/questions/:id/undo-out', validate({ params: itemSchema, body: undoSchema }), async (req, res) => {
  const by = await member(req, 'put questions back');
  res.json(await questionChecker.takeBack((req.validated.params as z.infer<typeof itemSchema>).id, (req.validated.body as z.infer<typeof undoSchema>).removedAt, by));
});

export const adminQuestionCheckerRoutes = router;
