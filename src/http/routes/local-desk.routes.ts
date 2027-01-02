import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { requireAnyEditorRight, requireEditorRight, requireLocalDeskAccess } from '../../modules/harness/local-editor.js';
import {
  editorAnswerBodySchema,
  editorGoalBodySchema,
  harnessController,
  idParamSchema,
  localDeskBringBackBodySchema,
  localDeskCampaignParamSchema,
  localDeskTopicParamSchema,
  localDeskConfirmIdeaBodySchema,
  localDeskCreateOrderBodySchema,
  localDeskDecisionParamSchema,
  localDeskDeclineIdeaBodySchema,
  localDeskIdeaParamSchema,
  localDeskOrderParamSchema,
  localDeskPressParamSchema,
  localDeskReadItBodySchema,
  localDeskReadQuerySchema,
  localDeskReviewBodySchema,
  localDeskReviewParamSchema,
  refusedParamSchema,
} from '../../modules/harness/index.js';

// Scoped router for the pages of an HQ editor who is no admin: local questions, goals, doubtful answers.
// Mounted BEFORE /api/v1/admin/harness so an ordinary `user` holding a fresh row in
// `harness.local_desk_editors` can open ONLY these endpoints, each behind its own right (checked fresh by PK on
// every request, zero cache), while shared sign-in stays untouched and every other
// admin/HQ/CMS endpoint returns 403.
const router = Router();
router.use(authMiddleware);
router.get('/me', requireAnyEditorRight, harnessController.localDeskMe);

const goals = Router();
goals.use(requireEditorRight('goals'));
goals.get('/', harnessController.editorGoals);
goals.post('/:id', validate({ params: idParamSchema, body: editorGoalBodySchema }), harnessController.editorDecideGoal);
goals.delete('/decisions/:decisionId', validate({ params: localDeskDecisionParamSchema }), harnessController.editorUndo('goals'));
router.use('/goals', goals);

const answers = Router();
answers.use(requireEditorRight('answers'));
answers.get('/', harnessController.editorAnswers);
answers.post('/doubts/:id', validate({ params: idParamSchema, body: editorAnswerBodySchema }), harnessController.editorDecideDoubt);
answers.post('/refused/:id', validate({ params: refusedParamSchema, body: editorAnswerBodySchema }), harnessController.editorDecideRefused);
answers.delete('/decisions/:decisionId', validate({ params: localDeskDecisionParamSchema }), harnessController.editorUndo('answers'));
router.use('/answers', answers);

// Local questions: everything below.
router.use(requireLocalDeskAccess);
router.get('/', validate({ query: localDeskReadQuerySchema }), harnessController.localDeskRead);
router.post('/review/:itemId', validate({ params: localDeskReviewParamSchema, body: localDeskReviewBodySchema }), harnessController.localDeskReview);
router.post('/bring-back/:itemId', validate({ params: localDeskReviewParamSchema, body: localDeskBringBackBodySchema }), harnessController.localDeskBringBack);
router.post('/read-it/:itemId', validate({ params: localDeskReviewParamSchema, body: localDeskReadItBodySchema }), harnessController.localDeskReadIt);
router.delete('/decisions/:decisionId', validate({ params: localDeskDecisionParamSchema }), harnessController.localDeskUndoDecision);
router.post('/orders', validate({ body: localDeskCreateOrderBodySchema }), harnessController.localDeskCreateOrder);
router.get('/presses/:requestKey', validate({ params: localDeskPressParamSchema }), harnessController.localDeskPress);
router.post('/presses/:requestKey/give-up', validate({ params: localDeskPressParamSchema }), harnessController.localDeskGiveUpPress);
router.post('/orders/:orderId/cancel', validate({ params: localDeskOrderParamSchema }), harnessController.localDeskCancelOrder);
router.post('/refill/:orderId/cancel', validate({ params: localDeskOrderParamSchema }), harnessController.localDeskCancelRefill);
router.post('/campaigns/:campaignId/stop', validate({ params: localDeskCampaignParamSchema }), harnessController.localDeskStopCampaign);
router.post('/topics/:topicId/stop', validate({ params: localDeskTopicParamSchema }), harnessController.localDeskStopTopic);
router.post('/ideas/:ideaId/confirm', validate({ params: localDeskIdeaParamSchema, body: localDeskConfirmIdeaBodySchema }), harnessController.localDeskConfirmIdea);
router.post('/ideas/:ideaId/decline', validate({ params: localDeskIdeaParamSchema, body: localDeskDeclineIdeaBodySchema }), harnessController.localDeskDeclineIdea);

export { router as localDeskRoutes };
