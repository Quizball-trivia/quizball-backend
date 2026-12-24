import {
  codenamesController, codenamesGuestSessionRequired, codenamesWordDailyController, dayQuerySchema, flipSchema, reviewQuerySchema, startSchema, stopSchema,
  wordFlipSchema, wordReviewQuerySchema, wordStartSchema,
} from '../../modules/codenames/index.js';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import type { ZodTypeAny } from 'zod';
import { bucketIp } from '../../core/ip-bucket.js';
import { codenamesWordsController, practiceQuerySchema } from '../../modules/codenames/codenames.words.js';
import { resolveTrustedClientIp } from '../client-ip.js';
import { guestHttpBudget, requireGuestHttpEnabled } from '../middleware/guest-http-budget.js';
import { validate } from '../middleware/validate.js';
import { createDailyGameRouter } from './daily-game.router.js';

/** A Football Codenames daily run is a start, at most 25 flips and a stop per clue: well inside the guest budgets. */
const dailyRouter = (controller: typeof codenamesController, schemas: { start: ZodTypeAny; flip: ZodTypeAny; reviewQuery: ZodTypeAny }) => createDailyGameRouter({
  name: 'codenames',
  guestBudget: { address: 3_000, session: 500 },
  guestSessionRequired: codenamesGuestSessionRequired,
  schemas: { start: schemas.start, dayQuery: dayQuerySchema, reviewQuery: schemas.reviewQuery },
  start: controller.start,
  moves: [
    { path: 'flip', schema: schemas.flip, handler: controller.flip },
    { path: 'stop', schema: stopSchema, handler: controller.stop },
  ],
  current: controller.current,
  boards: controller.boards,
  review: controller.review,
  leaderboard: controller.leaderboard,
});
/** The picture boards (their calendar ends where the word boards begin). */
const daily = dailyRouter(codenamesController, { start: startSchema, flip: flipSchema, reviewQuery: reviewQuerySchema });
const wordDaily = dailyRouter(codenamesWordDailyController, { start: wordStartSchema, flip: wordFlipSchema, reviewQuery: wordReviewQuerySchema });

// Solo word boards: unranked practice, no account and no run row (the board is played on the device).
const practiceLimiter = rateLimit({
  windowMs: 60_000,
  max: 20,
  keyGenerator: (req) => bucketIp(resolveTrustedClientIp(req)),
  standardHeaders: true,
  legacyHeaders: false,
  message: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests, please try again later', details: null, request_id: null },
});

export const codenamesRoutes = Router();
// Hourly per address (shared across replicas, in Redis) on top of the per-process burst limit: a board costs a deal.
const practiceBudget = guestHttpBudget('codenames-words-address', 600, (req) => bucketIp(resolveTrustedClientIp(req)));
codenamesRoutes.get('/words/practice', requireGuestHttpEnabled, practiceLimiter, practiceBudget, validate({ query: practiceQuerySchema }), codenamesWordsController.practice);
codenamesRoutes.use('/words/daily', wordDaily);
codenamesRoutes.use(daily);
