import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { bucketIp } from '../../core/ip-bucket.js';
import { practiceQuestionsController, practiceQuestionsQuerySchema } from '../../modules/practice-questions/practice-questions.js';
import { resolveTrustedClientIp } from '../client-ip.js';
import { guestHttpBudget, requireGuestHttpEnabled } from '../middleware/guest-http-budget.js';
import { validate } from '../middleware/validate.js';

// One call is one match of several minutes: a low burst limit per process, and an hourly one shared across replicas.
const burst = rateLimit({
  windowMs: 60_000,
  max: 10,
  keyGenerator: (req) => bucketIp(resolveTrustedClientIp(req)),
  standardHeaders: true,
  legacyHeaders: false,
  message: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests, please try again later', details: null, request_id: null },
});
const hourly = guestHttpBudget('practice-questions-address', 60, (req) => bucketIp(resolveTrustedClientIp(req)));

/** GET /api/v1/practice-questions?game=chess|treble&lang=en: one match's questions with their answers. No account. */
export const practiceQuestionsRoutes = Router();
practiceQuestionsRoutes.get('/', requireGuestHttpEnabled, burst, validate({ query: practiceQuestionsQuerySchema }), hourly, practiceQuestionsController.deal);
