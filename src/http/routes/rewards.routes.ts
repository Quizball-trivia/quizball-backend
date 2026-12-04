import { Router } from 'express';
import { z } from 'zod';
import { authMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { rewardsState, setTimeZone } from '../../modules/rewards/rewards.read.js';
import { guestTray } from '../../modules/rewards/rewards.guest.js';
import { buyStreakFreeze, repairStreak } from '../../modules/rewards/streak.service.js';
import { isRewardsEnabled } from '../../modules/rewards/rewards.service.js';
import { guestAuthMiddleware } from '../../modules/guest/guest.middleware.js';
import { AppError, ErrorCode } from '../../core/errors.js';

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
// `expectedUserId`: the account the client's purchase intent belongs to (optional; older clients send none).
const purchaseBody = z.object({ requestId: z.string().uuid(), expectedUserId: z.string().uuid().optional() });
const repairBody = purchaseBody.extend({ lostDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
/** Refused before anything runs, so the intent's request id stays unused for the account it belongs to. */
function assertSameAccount(userId: string, expectedUserId: string | undefined): void {
  if (expectedUserId !== undefined && expectedUserId.toLowerCase() !== userId.toLowerCase()) {
    throw new AppError('Signed in as another account', 409, ErrorCode.ACCOUNT_MISMATCH);
  }
}
/** The streak purchases exist only while the rewards are on (checked before sign-in, so nothing else runs). */
const streakOn: import('express').RequestHandler = (_req, res, next) => {
  if (!isRewardsEnabled()) { res.status(404).json({ enabled: false }); return; }
  next();
};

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

/** Buy one streak freeze with coins (below the cap); `requestId` makes a retry replay the same purchase. */
router.post('/streak/freeze', streakOn, authMiddleware, validate({ body: purchaseBody }), async (req, res) => {
  const { requestId, expectedUserId } = req.validated.body as z.infer<typeof purchaseBody>;
  res.setHeader('Cache-Control', 'private, no-store');
  assertSameAccount(req.user!.id, expectedUserId);
  res.json(await buyStreakFreeze(req.user!.id, requestId));
});

/** Repair a lost streak with coins, inside its repair window. */
router.post('/streak/repair', streakOn, authMiddleware, validate({ body: repairBody }), async (req, res) => {
  const { requestId, lostDay, expectedUserId } = req.validated.body as z.infer<typeof repairBody>;
  res.setHeader('Cache-Control', 'private, no-store');
  assertSameAccount(req.user!.id, expectedUserId);
  res.json(await repairStreak(req.user!.id, requestId, lostDay));
});

/** A guest session's tray: what signing up keeps (Matchday 1, Debut, coins up to the cap). */
router.get('/guest-tray', guestAuthMiddleware, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.json((await guestTray(req.guest!.id)) ?? { enabled: false });
});

export { router as rewardsRoutes };
