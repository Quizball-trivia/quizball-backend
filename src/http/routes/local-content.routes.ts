import { Router, type Request, type RequestHandler } from 'express';
import { logger } from '../../core/logger.js';
import { localCountry } from '../../core/local-country.js';
import { resolveTrustedClientIp } from '../client-ip.js';
import { optionalAuthMiddleware } from '../middleware/auth.js';
import { countryDailySwitches } from '../../modules/daily/daily.countries.settings.js';
import { homeOf } from '../../modules/daily/daily.home.js';
import { GRID_DAILY_GAME, gridDailyService } from '../../modules/grid-daily/index.js';
import { footballRaceService } from '../../modules/football-race/football-race.countries.js';
import { FOOTBALL_RACE_GAME } from '../../modules/football-race/football-race.repo.js';
import { tenableDailyService } from '../../modules/tenable-daily/tenable-daily.countries.js';
import { TENABLE_GAME } from '../../modules/tenable-daily/tenable-daily.service.js';
import { sharedPlayerDailyService } from '../../modules/shared-player-daily/shared-player-daily.countries.js';
import { guestToday } from '../../modules/daily-challenges/guest-days.js';
import { anyLocalQuestions, guestsOn, localToday, NO_LOCAL_TODAY } from '../../modules/daily-challenges/local-questions.js';

const router = Router();

/** Whether some country's daily is switched on. Memory only. */
const anyOwnDays = (): boolean => { const { games, markets } = countryDailySwitches.known(); return games.size > 0 && markets.size > 0; };
/** The dailies whose whole day is the country's own for whoever starts now: 'grid-daily', 'tenable', 'football-race'. */
async function ownDays(req: Request): Promise<{ days?: string[]; pairs?: number }> {
  if (!anyOwnDays()) return {};
  try {
    const [who, home] = [req.user?.id ?? null, homeOf(req)];
    const [board, list, race, pairs] = await Promise.all([gridDailyService.ownBoard(who, home), tenableDailyService.ownList(who, home), footballRaceService.ownRace(who, home), sharedPlayerDailyService.ownPairs(who, home)]);
    const days = [...(board ? [GRID_DAILY_GAME] : []), ...(list ? [TENABLE_GAME] : []), ...(race ? [FOOTBALL_RACE_GAME] : [])];
    return { ...(days.length > 0 && { days }), ...(pairs > 0 && { pairs }) };
  } catch (error) {
    logger.warn({ err: error }, 'Whether a daily is the country’s own could not be read');
    return {};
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
 * `days`: the dailies whose whole day is the country's own; missing when there is none.
 * `pairs`: how many pairs of today's Played for Both are; missing when none is. */
router.get('/me', offIsNobody, optionalAuthMiddleware, async (req, res) => {
  const [today, own] = await Promise.all([
    req.user ? localToday(req.user) : guestsOn() ? guestToday(localCountry(resolveTrustedClientIp(req))) : NO_LOCAL_TODAY,
    ownDays(req),
  ]);
  if (!res.headersSent) res.json(own.days || own.pairs ? { ...today, country: today.country ?? homeOf(req), ...own } : today);
});

export const localContentRoutes = router;
