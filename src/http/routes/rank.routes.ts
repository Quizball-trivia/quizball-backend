import { Router } from 'express';
import { z } from 'zod';
import { authMiddleware, optionalAuthMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { boardQueryFields, resolveBoardFilter, type BoardQuery } from '../../modules/leaderboards/board-filter.js';
import { RANKED_GAMES } from '../../modules/rank/rank.games.js';
import { rankService } from '../../modules/rank/rank.service.js';
import { userGameStandings, userGamesParams, userGamesQuery } from '../../modules/rank/rank.profile.js';

/**
 * Season 3: the per-game rank layer's reads. `/state` is the release state the web follows (which games have a ranked
 * queue now); boards are public like the other boards; `/me` is the caller's own standing; `/users/:id/games` is a
 * player's standings for their profile (behind their Stats visibility).
 */
const router = Router();

const gameParams = z.object({ game: z.string().regex(/^[a-z0-9_]{2,32}$/).refine((game) => Boolean(RANKED_GAMES[game]), 'unknown game') });
const boardQuery = z.object({ ...boardQueryFields, limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).max(10_000).default(0) });

router.get('/state', async (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=30');
  res.json(await rankService.state());
});

router.get('/games/:game/board', optionalAuthMiddleware, validate({ params: gameParams, query: boardQuery }), async (req, res) => {
  const { game } = req.validated.params as z.infer<typeof gameParams>;
  const query = req.validated.query as z.infer<typeof boardQuery>;
  const filter = await resolveBoardFilter(req, query as BoardQuery);
  res.setHeader('Vary', 'Authorization');
  res.setHeader('Cache-Control', 'private, max-age=5');
  res.json(filter ? await rankService.board(game, filter, query.limit, query.offset) : { entries: [], bands: [], season: null });
});

router.get('/games/:game/board/me', authMiddleware, validate({ params: gameParams, query: z.object(boardQueryFields) }), async (req, res) => {
  const filter = await resolveBoardFilter(req, req.validated.query as BoardQuery);
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(filter ? await rankService.boardMe(req.user!.id, (req.validated.params as z.infer<typeof gameParams>).game, filter) : null);
});

router.get('/games/:game/me', authMiddleware, validate({ params: gameParams }), async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await rankService.me(req.user!.id, (req.validated.params as z.infer<typeof gameParams>).game));
});

router.get('/users/:id/games', authMiddleware, validate({ params: userGamesParams, query: userGamesQuery }), async (req, res) => {
  const { id } = req.validated.params as z.infer<typeof userGamesParams>;
  const { season } = req.validated.query as z.infer<typeof userGamesQuery>;
  // Per viewer (visibility, friendship): never cached.
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await userGameStandings(req.user!.id, id, season));
});

export { router as rankRoutes };
