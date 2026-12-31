import { Router, type RequestHandler } from 'express';
import { optionalAuthMiddleware } from '../middleware/auth.js';
import { anyLocalQuestions, localToday, NO_LOCAL_TODAY } from '../../modules/daily-challenges/local-questions.js';

const router = Router();

// Asked with every home page. While nothing is switched on it costs nobody anything, not even the look at who asks.
const offIsNobody: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (anyLocalQuestions()) next();
  else res.json(NO_LOCAL_TODAY);
};

/** GET /api/v1/local-content/me: how many places of today's solo games are the player's country's own. A guest gets the world's set. */
router.get('/me', offIsNobody, optionalAuthMiddleware, async (req, res) => {
  res.json(await localToday(req.user));
});

export const localContentRoutes = router;
