import { Router, type RequestHandler } from 'express';
import { optionalAuthMiddleware } from '../middleware/auth.js';
import { anyLocalQuestions, localToday, NO_LOCAL_TODAY } from '../../modules/daily-challenges/local-questions.js';

const router = Router();

/** Whatever hangs (the sign-in, the cache, the database): the home page is not held longer than this, and shows nothing of it. */
export const ANSWER_MS = 2_000;

// Asked with every home page. While nothing is switched on it costs nobody anything, not even the look at who asks.
const offIsNobody: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!anyLocalQuestions()) { res.json(NO_LOCAL_TODAY); return; }
  const late = setTimeout(() => { if (!res.headersSent) res.json(NO_LOCAL_TODAY); }, ANSWER_MS);
  res.on('close', () => clearTimeout(late));
  next();
};

/** GET /api/v1/local-content/me: how many places of today's solo games are the player's country's own. A guest gets the world's set. */
router.get('/me', offIsNobody, optionalAuthMiddleware, async (req, res) => {
  const today = await localToday(req.user);
  if (!res.headersSent) res.json(today);
});

export const localContentRoutes = router;
