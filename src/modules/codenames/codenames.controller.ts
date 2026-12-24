import type { Request, Response } from 'express';
import { guestSessionRequired } from '../daily/daily.errors.js';
import { codenamesService } from './codenames.service.js';
import type { Player } from './codenames.types.js';
import { codenamesWordDaily } from './codenames.word-daily.js';
import type { DayQuery, FlipRequest, ReviewQuery, StartRequest, StopRequest, WordReviewQuery, WordStartRequest } from './codenames.schemas.js';

function playerOf(req: Request): Player {
  if (req.user) return { kind: 'member', userId: req.user.id };
  if (req.guest) return { kind: 'guest', guestId: req.guest.id };
  throw guestSessionRequired();
}

type Service = {
  start(day: string, player: Player, contentVersion?: number, locale?: string): Promise<unknown>;
  flip(player: Player, runId: string, version: number, card: number): Promise<unknown>;
  stop(player: Player, runId: string, version: number): Promise<unknown>;
  current(player: Player, day: string | undefined): Promise<unknown>;
  boards(): Promise<unknown>;
  review(day: string, locale?: string): Promise<unknown>;
  leaderboard(day: string | undefined, userId: string | null): Promise<unknown>;
};

/** One set of handlers for the picture daily and the word daily that follows it. */
const controllerOf = (service: Service) => ({
  async start(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as StartRequest & WordStartRequest;
    res.json(await service.start(body.day, playerOf(req), body.contentVersion, body.locale));
  },
  async flip(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as FlipRequest;
    res.json(await service.flip(playerOf(req), body.runId, body.version, body.card));
  },
  async stop(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as StopRequest;
    res.json(await service.stop(playerOf(req), body.runId, body.version));
  },
  async current(req: Request, res: Response): Promise<void> {
    const query = req.validated.query as DayQuery;
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(await service.current(playerOf(req), query.day));
  },
  async boards(_req: Request, res: Response): Promise<void> {
    const index = await service.boards();
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(index);
  },
  async review(req: Request, res: Response): Promise<void> {
    const { day, locale } = req.validated.query as ReviewQuery & WordReviewQuery;
    const review = await service.review(day, locale);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json(review);
  },
  async leaderboard(req: Request, res: Response): Promise<void> {
    const query = req.validated.query as DayQuery;
    const board = await service.leaderboard(query.day, req.user?.id ?? null);
    const anonymous = !req.headers.authorization && !req.cookies?.qb_access_token;
    res.setHeader('Cache-Control', anonymous ? 'public, max-age=15' : 'private, no-store');
    res.json(board);
  },
});

export const codenamesController = controllerOf(codenamesService);
export const codenamesWordDailyController = controllerOf(codenamesWordDaily);
