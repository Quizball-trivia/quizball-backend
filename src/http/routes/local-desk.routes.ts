import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { requireLocalDeskAccess } from '../../modules/harness/local-editor.js';
import {
  harnessController,
  localDeskConfirmIdeaBodySchema,
  localDeskCreateOrderBodySchema,
  localDeskDecisionParamSchema,
  localDeskDeclineIdeaBodySchema,
  localDeskIdeaParamSchema,
  localDeskOrderParamSchema,
  localDeskPressParamSchema,
  localDeskReadQuerySchema,
  localDeskReviewBodySchema,
  localDeskReviewParamSchema,
} from '../../modules/harness/index.js';

// Scoped router for HQ -> Local content (Tato's desk).
// Mounted BEFORE /api/v1/admin/harness so an ordinary `user` holding a fresh row in
// `harness.local_desk_editors` can open ONLY these endpoints (checked fresh by PK on
// every request, zero cache), while shared sign-in stays untouched and every other
// admin/HQ/CMS endpoint returns 403.
const router = Router();
router.use(authMiddleware, requireLocalDeskAccess);

router.get('/me', harnessController.localDeskMe);
router.get('/', validate({ query: localDeskReadQuerySchema }), harnessController.localDeskRead);
router.post('/review/:itemId', validate({ params: localDeskReviewParamSchema, body: localDeskReviewBodySchema }), harnessController.localDeskReview);
router.delete('/decisions/:decisionId', validate({ params: localDeskDecisionParamSchema }), harnessController.localDeskUndoDecision);
router.post('/orders', validate({ body: localDeskCreateOrderBodySchema }), harnessController.localDeskCreateOrder);
router.get('/presses/:requestKey', validate({ params: localDeskPressParamSchema }), harnessController.localDeskPress);
router.post('/presses/:requestKey/give-up', validate({ params: localDeskPressParamSchema }), harnessController.localDeskGiveUpPress);
router.post('/orders/:orderId/cancel', validate({ params: localDeskOrderParamSchema }), harnessController.localDeskCancelOrder);
router.post('/ideas/:ideaId/confirm', validate({ params: localDeskIdeaParamSchema, body: localDeskConfirmIdeaBodySchema }), harnessController.localDeskConfirmIdea);
router.post('/ideas/:ideaId/decline', validate({ params: localDeskIdeaParamSchema, body: localDeskDeclineIdeaBodySchema }), harnessController.localDeskDeclineIdea);

export { router as localDeskRoutes };
