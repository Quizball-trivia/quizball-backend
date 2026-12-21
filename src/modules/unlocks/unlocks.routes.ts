import { Router } from 'express';
import type { z } from 'zod';
import { authMiddleware } from '../../http/middleware/auth.js';
import { validate } from '../../http/middleware/validate.js';
import { assertCapability } from '../users/capabilities.js';
import { claimBodySchema, seenBodySchema } from './unlocks.schemas.js';
import { claimUnlocks, markUnlocksSeen, pendingUnlockCount } from './unlocks.service.js';

/** Mounted at /api/v1/unlocks. Every answer carries `enabled`; switched off: `{ enabled: false, events: [] }`. */
export const unlocksRoutes = Router();
unlocksRoutes.use(authMiddleware);

/** How many unlocks wait for this member (cheap; the web claims only when there are some). */
unlocksRoutes.get('/pending-count', async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await pendingUnlockCount(req.user!.id));
});

/** Hands this device up to `limit` (default 5) unseen unlocks, oldest first; another device then gets the rest. */
unlocksRoutes.post('/claim', validate({ body: claimBodySchema }), async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  const body = (req.validated.body ?? {}) as z.infer<typeof claimBodySchema>;
  res.json(await claimUnlocks(req.user!.id, { limit: body.limit }));
});

/** Marks unlocks seen that this device's claim (`claimToken`) still holds (each revealed card). */
unlocksRoutes.post('/seen', validate({ body: seenBodySchema }), async (req, res) => {
  assertCapability(req.user!, 'wallet');
  const body = req.validated.body as z.infer<typeof seenBodySchema>;
  res.json(await markUnlocksSeen(req.user!.id, body.ids, body.claimToken));
});
