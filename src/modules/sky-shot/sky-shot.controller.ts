import type { Request, Response } from 'express';
import { playerOf, type AnswerRequest, type DayQuery, type MoveRequest, type ReviewQuery, type StartRequest } from '../wordgame-daily/wordgame-daily.shared.js';
import { skyShotService } from './sky-shot.service.js';

export const skyShotController = {
  async start(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as StartRequest;
    res.json(await skyShotService.start(body.day, playerOf(req), body.contentVersion, body.locale));
  },
  async next(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as MoveRequest;
    res.json(await skyShotService.next(playerOf(req), body.runId, body.version));
  },
  async answer(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as AnswerRequest;
    res.json(await skyShotService.answer(playerOf(req), body.runId, body.version, body.answer));
  },
  async current(req: Request, res: Response): Promise<void> {
    const query = req.validated.query as DayQuery;
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(await skyShotService.current(playerOf(req), query.day));
  },
  async boards(_req: Request, res: Response): Promise<void> {
    const index = await skyShotService.boards();
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(index);
  },
  /** Only closed days are served, and a closed day only changes through a (rare) correction. */
  async review(req: Request, res: Response): Promise<void> {
    const { day, locale } = req.validated.query as ReviewQuery;
    const review = await skyShotService.review(day, locale);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json(review);
  },
  /** Members see their own row in `me`; guests are never on the board. */
  async leaderboard(req: Request, res: Response): Promise<void> {
    const query = req.validated.query as DayQuery;
    const board = await skyShotService.leaderboard(query.day, req.user?.id ?? null);
    const anonymous = !req.headers.authorization && !req.cookies?.qb_access_token;
    res.setHeader('Cache-Control', anonymous ? 'public, max-age=15' : 'private, no-store');
    res.json(board);
  },
  /** A member's own streak; a guest (or nobody) has none. */
  async streak(req: Request, res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(req.user ? await skyShotService.streak(req.user.id) : { current: 0, best: 0, playedToday: false });
  },
};
