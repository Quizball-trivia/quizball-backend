import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/require-role.js';
import { validate } from '../middleware/validate.js';
import {
  buildDaysBodySchema, createQuestionBodySchema, dayParamSchema, decideJudgementBodySchema, judgementParamSchema, judgementsQuerySchema,
  listQuestionsQuerySchema, questionParamSchema, skyShotHqController, swapBodySchema, updateQuestionBodySchema,
} from '../../modules/sky-shot/sky-shot.questions.js';
import { askBuilderBodySchema, skyShotBuilderController } from '../../modules/sky-shot/sky-shot.builder.js';

// Admin-only: Sky Shot in HQ (the question library, the days built from it, and the judge's verdicts to review).
const router = Router();
router.use(authMiddleware, requireRole('admin'));

router.get('/questions', validate({ query: listQuestionsQuerySchema }), skyShotHqController.questions);
router.post('/questions', validate({ body: createQuestionBodySchema }), skyShotHqController.createQuestion);
router.get('/questions/:id', validate({ params: questionParamSchema }), skyShotHqController.question);
router.put('/questions/:id', validate({ params: questionParamSchema, body: updateQuestionBodySchema }), skyShotHqController.updateQuestion);
router.get('/days', skyShotHqController.days);
router.post('/days/build', validate({ body: buildDaysBodySchema }), skyShotHqController.buildDays);
router.post('/days/:day/swap', validate({ params: dayParamSchema, body: swapBodySchema }), skyShotHqController.swap);
router.get('/progress', skyShotHqController.progress);
router.get('/judgements', validate({ query: judgementsQuerySchema }), skyShotHqController.judgements);
router.post('/judgements/:id', validate({ params: judgementParamSchema, body: decideJudgementBodySchema }), skyShotHqController.decideJudgement);

router.get('/builder', skyShotBuilderController.view);
router.post('/builder/requests', validate({ body: askBuilderBodySchema }), skyShotBuilderController.ask);

export const adminSkyShotRoutes = router;
