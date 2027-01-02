import { Router, type Request, type Response } from 'express';
import { guestSessionRequired } from '../../modules/daily/daily.errors.js';
import { NEW_GAME_SERVICES } from '../../modules/new-games/new-games.service.js';
import {
  dayQuerySchema, moveSchema, playerOf, reviewQuerySchema, startSchema, type DayQuery, type MoveRequest, type ReviewQuery, type StartRequest,
} from '../../modules/wordgame-daily/wordgame-daily.shared.js';
import { createDailyGameRouter } from './daily-game.router.js';

/** The routes of the games in new-games.ts, each under its own key: /moon-ball/start, /moon-ball/<move>, … */
export function newGamesRoutes(services = NEW_GAME_SERVICES): Router {
  const router = Router();
  for (const { game, code, core, play } of services) {
    const move = (name: string) => async (req: Request, res: Response): Promise<void> => {
      const { runId, version, ...body } = req.validated.body as MoveRequest & Record<string, unknown>;
      res.json(await play(name, playerOf(req), runId, version, body));
    };
    router.use(`/${game.key}`, createDailyGameRouter({
      name: game.key, guestBudget: { address: 3_000, session: 500 }, guestSessionRequired,
      schemas: { start: startSchema, dayQuery: dayQuerySchema, reviewQuery: reviewQuerySchema },
      start: async (req, res) => { const body = req.validated.body as StartRequest; res.json(await core.start(body.day, playerOf(req), body.contentVersion)); },
      moves: Object.entries(code.moves).map(([path, m]) => ({ path, schema: moveSchema.extend(m.body).strict(), handler: move(path) })),
      current: async (req, res) => { res.setHeader('Cache-Control', 'private, no-store'); res.json(await core.current(playerOf(req), (req.validated.query as DayQuery).day)); },
      boards: async (_req, res) => { const index = await core.boards(); res.setHeader('Cache-Control', 'public, max-age=300'); res.json(index); },
      review: async (req, res) => {
        const { day } = req.validated.query as ReviewQuery;
        const shown = { day, ...code.review((await core.closedDay(day)).parts) };
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.json(shown);
      },
      leaderboard: async (req, res) => { res.setHeader('Cache-Control', 'private, no-store'); res.json(await core.leaderboard((req.validated.query as DayQuery).day, req.user?.id ?? null)); },
    }));
  }
  return router;
}
