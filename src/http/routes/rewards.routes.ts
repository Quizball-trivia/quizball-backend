import { Router } from 'express';
import { z } from 'zod';
import { authMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { rewardsState, setTimeZone } from '../../modules/rewards/rewards.read.js';
import { guestTray } from '../../modules/rewards/rewards.guest.js';
import { guestAuthMiddleware } from '../../modules/guest/guest.middleware.js';

/**
 * Season 3 Matchday and daily rewards (members only). `/me` is the caller's Matchday, calendar, streak and today's
 * caps, plus what one finish counted for when `source` and `ref` are given (the reward sheet). `{ enabled: false }`
 * while the rewards are off.
 */
const router = Router();

const finishQuery = z.object({
  source: z.string().regex(/^[a-z0-9_:]{2,40}$/).optional(),
  ref: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
});
const zoneBody = z.object({ timeZone: z.string().min(1).max(64) });

router.get('/me', authMiddleware, validate({ query: finishQuery }), async (req, res) => {
  const { source, ref } = req.validated.query as z.infer<typeof finishQuery>;
  res.setHeader('Cache-Control', 'private, no-store');
  const state = await rewardsState(req.user!.id, source && ref ? { source, ref } : undefined);
  res.json(state ?? { enabled: false });
});

router.post('/time-zone', authMiddleware, validate({ body: zoneBody }), async (req, res) => {
  const { timeZone } = req.validated.body as z.infer<typeof zoneBody>;
  const result = await setTimeZone(req.user!.id, timeZone);
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(result ?? { enabled: false });
});

/** A guest session's tray: what signing up keeps (Matchday 1, Debut, coins up to the cap). */
router.get('/guest-tray', guestAuthMiddleware, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.json((await guestTray(req.guest!.id)) ?? { enabled: false });
});

export { router as rewardsRoutes };
