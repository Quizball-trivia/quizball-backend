import { Router } from 'express';
import { config } from '../../core/config.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { authMiddleware } from '../../http/middleware/auth.js';
import { validate } from '../../http/middleware/validate.js';
import { assertCapability } from '../users/capabilities.js';
import { gameHistory } from './play.history.service.js';
import { favouritesBodySchema, historyParamsSchema, type FavouritesBody, type HistoryParams } from './play.schemas.js';
import { playService } from './play.service.js';

/**
 * Mounted at /api/v1/play. The Season 3 Play page's own data: the member's pinned games, the daily run games they
 * finished today and their record in one game. Members only (guests keep favourites in their browser). Switched off (SEASON3_PLAY_ENABLED) every
 * route answers 404 feature_disabled before sign-in, validation or any database work.
 */
export const playRoutes = Router();
playRoutes.use((_req, _res, next) => {
  if (!config.SEASON3_PLAY_ENABLED) throw new AppError('Play sync is switched off', 404, ErrorCode.FEATURE_DISABLED);
  next();
});
playRoutes.use(authMiddleware);

playRoutes.get('/favourites', async (req, res) => {
  assertCapability(req.user!, 'profileEdit');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await playService.favourites(req.user!.id));
});

/** Replaces the list whole (order kept; at most 30, each once, known games only). */
playRoutes.put('/favourites', validate({ body: favouritesBodySchema }), async (req, res) => {
  assertCapability(req.user!, 'profileEdit');
  res.setHeader('Cache-Control', 'private, no-store');
  const { games, onlyIfNew } = req.validated.body as FavouritesBody;
  res.json(await playService.saveFavourites(req.user!.id, games, { onlyIfNew }));
});

playRoutes.get('/done-today', async (req, res) => {
  assertCapability(req.user!, 'progression');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await playService.doneToday(req.user!.id));
});

/** The caller's record in one game (its page's "Your record"): solo runs, online and friend matches, latest plays. */
playRoutes.get('/history/:game', validate({ params: historyParamsSchema }), async (req, res) => {
  assertCapability(req.user!, 'progression');
  res.setHeader('Cache-Control', 'private, no-store');
  const { game } = req.validated.params as HistoryParams;
  res.json(await gameHistory(req.user!.id, game));
});
