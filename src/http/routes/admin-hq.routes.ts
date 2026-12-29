import { Router } from 'express';
import { validate } from '../middleware/validate.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/require-role.js';
import { hqController, analyticsQuerySchema } from '../../modules/hq/index.js';
import { moneyQuerySchema, purchasesQuerySchema } from '../../modules/hq-money/index.js';

// Admin-only: the numbers on the CMS "HQ" pages. What the agents do is under /admin/harness.
const router = Router();
router.use(authMiddleware, requireRole('admin'));

router.get('/analytics', validate({ query: analyticsQuerySchema }), hqController.analytics);
router.get('/analytics/main', hqController.mainNumbers);
router.get('/analytics/posthog', validate({ query: analyticsQuerySchema }), hqController.posthog);
router.get('/analytics/website', validate({ query: analyticsQuerySchema }), hqController.posthog);
router.get('/partners/table-derby', hqController.tableDerby);
router.get('/money', validate({ query: moneyQuerySchema }), hqController.money);
router.get('/money/purchases', validate({ query: purchasesQuerySchema }), hqController.moneyPurchases);
router.get('/money/stripe', validate({ query: moneyQuerySchema }), hqController.moneyStripe);

export const adminHqRoutes = router;
