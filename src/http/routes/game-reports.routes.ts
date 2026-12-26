import { Router } from 'express';
import { guestSessionRequired } from '../../modules/daily/daily.errors.js';
import { fileGameReport } from '../../modules/game-reports/game-reports.controller.js';
import { gameReportSchema } from '../../modules/game-reports/game-reports.schemas.js';
import { validate } from '../middleware/validate.js';
import { identifyPlayer, limiter } from './daily-game.router.js';

/** "Something is wrong here", from any game. */
const router = Router();
router.post('/', identifyPlayer({ name: 'reports', guestBudget: { address: 300, session: 60 }, guestSessionRequired }), limiter(6), validate({ body: gameReportSchema }), fileGameReport);

export const gameReportsRoutes = router;
