import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import type { z } from 'zod';
import { bucketIp } from '../../core/ip-bucket.js';
import { practiceSetParamsSchema, practiceSetQuerySchema } from '../../modules/practice-sets/practice-sets.schemas.js';
import { practiceSetOf } from '../../modules/practice-sets/practice-sets.service.js';
import { resolveTrustedClientIp } from '../client-ip.js';
import { validate } from '../middleware/validate.js';

// A round asks once; everything comes out of memory, so this only stops somebody who hammers it.
const burst = rateLimit({
  windowMs: 60_000,
  max: 60,
  keyGenerator: (req) => bucketIp(resolveTrustedClientIp(req)),
  standardHeaders: true,
  legacyHeaders: false,
  message: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests, please try again later', details: null, request_id: null },
});

/** GET /api/v1/practice-sets/:game?locale=en: what a public practice round plays, with its answers. No account, the same for everybody. */
export const practiceSetsRoutes = Router();
practiceSetsRoutes.get('/:game', burst, validate({ params: practiceSetParamsSchema, query: practiceSetQuerySchema }), async (req: Request, res: Response): Promise<void> => {
  const { game } = req.validated.params as z.infer<typeof practiceSetParamsSchema>;
  const { locale } = req.validated.query as z.infer<typeof practiceSetQuerySchema>;
  const set = await practiceSetOf(game, locale);
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400');
  res.json(set);
});
