import { Router } from 'express';
import { authMiddleware, optionalAuthMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import {
  podcastQuizAnswerBodySchema, podcastQuizParamSchema, podcastQuizQuestionBodySchema,
} from '../../modules/podcast-quiz/podcast-quiz.schemas.js';
import { podcastQuizController } from '../../modules/podcast-quiz/podcast-quiz.controller.js';

const router = Router();
const params = podcastQuizParamSchema;

// Public: what the quiz is and who leads. Playing needs an account (one attempt each).
router.get('/:slug', optionalAuthMiddleware, validate({ params }), podcastQuizController.overview);
router.get('/:slug/leaderboard', optionalAuthMiddleware, validate({ params }), podcastQuizController.leaderboard);
router.post('/:slug/question', authMiddleware, validate({ params, body: podcastQuizQuestionBodySchema }), podcastQuizController.question);
router.post('/:slug/answer', authMiddleware, validate({ params, body: podcastQuizAnswerBodySchema }), podcastQuizController.answer);

export const podcastQuizRoutes = router;
