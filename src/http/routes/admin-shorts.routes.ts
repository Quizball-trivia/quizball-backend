import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { AuthorizationError } from '../../core/errors.js';
import { hqService } from '../../modules/hq/hq.service.js';
import { shortsAskBodies, shortsService } from '../../modules/harness/harness.shorts.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/require-role.js';
import { validate } from '../middleware/validate.js';

// Admin-only: HQ → Marketing → Shorts. Everyone in HQ can look; the team asks for Shorts, changes and approves them.
const router = Router();
router.use(authMiddleware, requireRole('admin'));

const id = z.string().regex(/^[\w-]{1,40}$/);
const idSchema = z.object({ id });
const fileSchema = z.object({ id, version: z.coerce.number().int().min(1).max(999) });
const faceSchema = z.object({ id, person: id });
const downloadSchema = z.object({ download: z.literal('1').optional() });

const ask = (path: (params: { id: string }) => string[]) => async (req: Request, res: Response): Promise<void> => {
  const me = await hqService.actingMember(req.user?.id);
  if (me.kind !== 'human' || me.status !== 'active') throw new AuthorizationError('Only active team members can do this.');
  const r = await shortsService.ask(path((req.validated.params ?? { id: '' }) as { id: string }), req.validated.body as object, { id: req.user?.id ?? null, name: me.name || 'HQ' }, undefined, () => res.destroyed);
  res.status(r.waiting ? 202 : 200).json(r);
};

router.get('/', async (_req, res) => { res.json(await shortsService.view()); });
router.post('/videos', validate({ body: shortsAskBodies.videos }), ask(() => ['videos']));
router.post('/settings', validate({ body: shortsAskBodies.settings }), ask(() => ['settings']));
router.post('/creators', validate({ body: shortsAskBodies.creators }), ask(() => ['creators']));
router.post('/videos/:id/names', validate({ params: idSchema, body: shortsAskBodies.names }), ask((p) => ['videos', p.id, 'names']));
router.get('/videos/:id/face/:person', validate({ params: faceSchema }), async (req, res) => {
  const p = req.validated.params as z.infer<typeof faceSchema>;
  res.json(await shortsService.face(p.id, p.person));
});
for (const what of ['comment', 'take-back', 'decide', 'post', 'unpost', 'posted'] as const) {
  router.post(`/:id/${what}`, validate({ params: idSchema, body: shortsAskBodies[what] }), ask((p) => [p.id, what]));
}
router.get('/:id/file/:version', validate({ params: fileSchema, query: downloadSchema }), async (req, res) => {
  const p = req.validated.params as z.infer<typeof fileSchema>;
  res.json(await shortsService.file(p.id, p.version, (req.validated.query as z.infer<typeof downloadSchema>).download === '1'));
});

export const adminShortsRoutes = router;
