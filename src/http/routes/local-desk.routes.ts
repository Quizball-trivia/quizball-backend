import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/require-role.js';
import { validate } from '../middleware/validate.js';
import {
  harnessController,
  localDeskCreateIdeaBodySchema,
  localDeskCreateOrderBodySchema,
  localDeskDecisionParamSchema,
  localDeskIdeaParamSchema,
  localDeskOrderParamSchema,
  localDeskReadQuerySchema,
  localDeskReviewBodySchema,
  localDeskReviewParamSchema,
} from '../../modules/harness/index.js';

// Scoped router for HQ -> Local content (Tato's desk).
// Mounted BEFORE /api/v1/admin/harness so `local_editor` accounts can open ONLY these endpoints
// while every other /api/v1/admin/* route remains strictly admin-only (403 for local_editor).
const router = Router();
router.use(authMiddleware, requireRole('admin', 'local_editor'));

router.get('/', validate({ query: localDeskReadQuerySchema }), harnessController.localDeskRead);
router.post('/review/:itemId', validate({ params: localDeskReviewParamSchema, body: localDeskReviewBodySchema }), harnessController.localDeskReview);
router.delete('/decisions/:decisionId', validate({ params: localDeskDecisionParamSchema }), harnessController.localDeskUndoDecision);
router.post('/orders', validate({ body: localDeskCreateOrderBodySchema }), harnessController.localDeskCreateOrder);
router.post('/orders/:orderId/cancel', validate({ params: localDeskOrderParamSchema }), harnessController.localDeskCancelOrder);
router.post('/ideas', validate({ body: localDeskCreateIdeaBodySchema }), harnessController.localDeskCreateIdea);
router.post('/ideas/:ideaId/confirm', validate({ params: localDeskIdeaParamSchema }), harnessController.localDeskConfirmIdea);
router.post('/ideas/:ideaId/cancel', validate({ params: localDeskIdeaParamSchema }), harnessController.localDeskCancelIdea);

export { router as localDeskRoutes };
