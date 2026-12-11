import { Router } from 'express';
import { authMiddleware } from '../../http/middleware/auth.js';
import { assertCapability } from '../users/capabilities.js';
import { realMoneyService } from '../store/real-money.service.js';
import { roadFor } from './season-road.service.js';

/** Mounted at /api/v1/season-road. */
export const seasonRoadRoutes = Router();
seasonRoadRoutes.use(authMiddleware);

/** The caller's Season Road: XP, level, every level's rewards and their state; `{ enabled: false }` while it is off. */
seasonRoadRoutes.get('/me', async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await roadFor(req.user!.id, { passCatchUp: (userId) => realMoneyService.catchUpSeasonPass(userId) }));
});
