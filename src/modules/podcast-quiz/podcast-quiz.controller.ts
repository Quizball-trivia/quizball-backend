import type { Request, Response } from 'express';
import type { z } from 'zod';
import { podcastQuizService } from './podcast-quiz.service.js';
import type { podcastQuizAnswerBodySchema, podcastQuizParamSchema, podcastQuizQuestionBodySchema } from './podcast-quiz.schemas.js';

const slugOf = (req: Request) => (req.validated.params as z.infer<typeof podcastQuizParamSchema>).slug;
const noStore = (res: Response) => res.setHeader('Cache-Control', 'private, no-store');

export const podcastQuizController = {
  async overview(req: Request, res: Response): Promise<void> {
    noStore(res);
    res.json(await podcastQuizService.overview(slugOf(req), req.user?.id ?? null));
  },
  async question(req: Request, res: Response): Promise<void> {
    const { index } = req.validated.body as z.infer<typeof podcastQuizQuestionBodySchema>;
    res.json(await podcastQuizService.question(slugOf(req), req.user!.id, index));
  },
  async answer(req: Request, res: Response): Promise<void> {
    const { index, answer } = req.validated.body as z.infer<typeof podcastQuizAnswerBodySchema>;
    res.json(await podcastQuizService.answer(slugOf(req), req.user!.id, index, answer));
  },
  async leaderboard(req: Request, res: Response): Promise<void> {
    noStore(res);
    res.json(await podcastQuizService.leaderboard(slugOf(req), req.user?.id ?? null));
  },
};
