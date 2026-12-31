import { Router, type RequestHandler } from 'express';
import { logger } from '../../core/logger.js';
import { localCountry } from '../../core/local-country.js';
import { resolveTrustedClientIp } from '../client-ip.js';
import { optionalAuthMiddleware } from '../middleware/auth.js';
import { countryDailySwitches } from '../../modules/daily/daily.countries.settings.js';
import { homeOf } from '../../modules/daily/daily.home.js';
import { GRID_DAILY_GAME, gridDailyService } from '../../modules/grid-daily/index.js';
import { guestToday } from '../../modules/daily-challenges/guest-days.js';
import { anyLocalQuestions, guestsOn, localToday, NO_LOCAL_TODAY } from '../../modules/daily-challenges/local-questions.js';

const router = Router();

/** Whether some country's daily is switched on. Memory only. */
const anyOwnDays = (): boolean => { const { games, markets } = countryDailySwitches.known(); return games.size > 0 && markets.size > 0; };
/** The dailies whose whole day is the country's own for whoever starts now: 'grid-daily'. */
async function ownDays(userId: string | null, home: string | null): Promise<string[]> {
  if (!home || !anyOwnDays()) return [];
  try {
    return (await gridDailyService.ownBoard(userId, home)) ? [GRID_DAILY_GAME] : [];
  } catch (error) {
    logger.warn({ err: error }, 'Whether a daily is the country’s own could not be read');
    return [];
  }
}

/** Whatever hangs (the sign-in, the cache, the database): the home page is not held longer than this, and shows nothing of it. */
export const ANSWER_MS = 2_000;

// Asked with every home page. While nothing is switched on it costs nobody anything, not even the look at who asks.
const offIsNobody: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!anyLocalQuestions() && !anyOwnDays()) { res.json(NO_LOCAL_TODAY); return; }
  const late = setTimeout(() => { if (!res.headersSent) res.json(NO_LOCAL_TODAY); }, ANSWER_MS);
  res.on('close', () => clearTimeout(late));
  next();
};

/** GET /api/v1/local-content/me: how many places of today's solo games are the player's country's own. Without an account the
 * country is the one of the address, looked up here and forgotten at once, and a game with a number is open for them.
 * `days`: the dailies whose whole day is the country's own; missing when there is none. */
router.get('/me', offIsNobody, optionalAuthMiddleware, async (req, res) => {
  const [today, days] = await Promise.all([
    req.user ? localToday(req.user) : guestsOn() ? guestToday(localCountry(resolveTrustedClientIp(req))) : NO_LOCAL_TODAY,
    ownDays(req.user?.id ?? null, homeOf(req)),
  ]);
  if (!res.headersSent) res.json(days.length > 0 ? { ...today, country: today.country ?? homeOf(req), days } : today);
});

export const localContentRoutes = router;
