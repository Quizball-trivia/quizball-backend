import type { Request, Response } from 'express';
import { guestSessionRequired } from '../daily/daily.errors.js';
import { homeOf } from '../daily/daily.home.js';
import { footballRaceService } from './football-race.countries.js';
import type { Player } from './football-race.types.js';
import type { ChooseRequest, DayQuery, PickRequest, ReviewQuery, StartRequest } from './football-race.schemas.js';

function playerOf(req: Request): Player {
  if (req.user) return { kind: 'member', userId: req.user.id };
  if (req.guest) return { kind: 'guest', guestId: req.guest.id };
  throw guestSessionRequired();
}

export const footballRaceController = {
  async start(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as StartRequest;
    res.json(await footballRaceService.start(playerOf(req), body, () => homeOf(req)));
  },
  async pick(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as PickRequest;
    res.json(await footballRaceService.pick(playerOf(req), body.runId, body.version, body.stat));
  },
  async choose(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as ChooseRequest;
    res.json(await footballRaceService.choose(playerOf(req), body.runId, body.version, body.nation));
  },
  async current(req: Request, res: Response): Promise<void> {
    const query = req.validated.query as DayQuery;
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(await footballRaceService.current(playerOf(req), query.day));
  },
  async boards(_req: Request, res: Response): Promise<void> {
    const index = await footballRaceService.boards();
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(index);
  },
  async review(req: Request, res: Response): Promise<void> {
    const { day, country } = req.validated.query as ReviewQuery;
    // Until there is one: that a day is not available is nothing to keep.
    res.setHeader('Cache-Control', 'private, no-store');
    const review = await footballRaceService.review(day, country);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json(review);
  },
  async leaderboard(req: Request, res: Response): Promise<void> {
    const query = req.validated.query as DayQuery;
    res.setHeader('Cache-Control', 'private, no-store');
    const { table, everybody } = await footballRaceService.leaderboard(query.day, req.user?.id ?? null, { home: () => homeOf(req), country: query.country });
    const anonymous = everybody && !req.headers.authorization && !req.cookies?.qb_access_token;
    res.setHeader('Cache-Control', anonymous ? 'public, max-age=15' : 'private, no-store');
    res.json(table);
  },
};
