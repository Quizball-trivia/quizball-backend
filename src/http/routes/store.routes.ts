import { Router, type RequestHandler } from 'express';
import { validate } from '../middleware/validate.js';
import { authMiddleware, optionalAuthMiddleware } from '../middleware/auth.js';
import { itemsController } from '../../modules/items/items.controller.js';
import { requireRole } from '../middleware/require-role.js';
import { config } from '../../core/config.js';
import {
  createCheckoutBodySchema,
  realMoneyOffersQuerySchema,
  realMoneyPurchaseParamsSchema,
  purchaseWithCoinsBodySchema,
  openCrateBodySchema,
  openCrateParamsSchema,
  devGrantSelfBodySchema,
  listStoreTransactionsQuerySchema,
  manualAdjustmentBodySchema,
  resetTicketWindowBodySchema,
  storeController,
} from '../../modules/store/index.js';
import { coinBundleParamsSchema, coinBundlePurchaseBodySchema, crateHistoryQuerySchema, crateIntentBodySchema } from '../../modules/store/store.schemas.js';
import { cratesOn, featureOff } from '../../modules/store/crates.service.js';
import { bundlesOff, bundlesOn } from '../../modules/store/bundles.service.js';

const router = Router();

/**
 * GET /api/v1/store/products
 * List active store products. Intentionally public (no auth) — catalog is visible to all.
 */
router.get('/products', storeController.listProducts);

/**
 * GET /api/v1/store/earn
 * Season 3: the items earned (not bought), with the path; signed in, also your progress. Empty while items are off.
 */
router.get('/earn', optionalAuthMiddleware, itemsController.listEarn);

/**
 * POST /api/v1/store/checkout
 * Create Stripe checkout session for selected product.
 */
router.post(
  '/checkout',
  authMiddleware,
  validate({ body: createCheckoutBodySchema }),
  storeController.createCheckout
);

/**
 * GET /api/v1/store/real-money/offers
 * Season 3 coin packs and bundles in this request's price tier, with what each gives this account now.
 */
router.get('/real-money/offers', authMiddleware, validate({ query: realMoneyOffersQuerySchema }), storeController.listRealMoneyOffers);

/**
 * GET /api/v1/store/real-money/purchases/:sessionId
 * The caller's own Season 3 purchase by its Checkout session id (the success page polls it).
 */
router.get(
  '/real-money/purchases/:sessionId',
  authMiddleware,
  validate({ params: realMoneyPurchaseParamsSchema }),
  storeController.getRealMoneyPurchase
);

/**
 * POST /api/v1/store/purchase-coins
 * Purchase ticket/avatar/chance-card products using coin balance.
 */
router.post(
  '/purchase-coins',
  authMiddleware,
  validate({ body: purchaseWithCoinsBodySchema }),
  storeController.purchaseWithCoins
);

/**
 * GET /api/v1/store/crates — the crates, their items and odds for this member (Season 3 + crates flag).
 * GET /api/v1/store/crates/history — the member's own opens, newest first.
 * GET /api/v1/store/crates/pending — the member's confirmed opens that have not settled (recovery).
 * POST /api/v1/store/crates/:crateId/intent — the member's pending open of this crate (made if none): its requestId.
 * POST /api/v1/store/crates/:crateId/open — open one for an intent's requestId (server-side draw, one charge each).
 */
// Checked before sign-in: with crates off nothing else runs (sign-in can look up a new account's country).
const cratesGate: RequestHandler = (_req, _res, next) => next(cratesOn() ? undefined : featureOff());
router.get('/crates', cratesGate, authMiddleware, storeController.listCrates);
router.get('/crates/history', cratesGate, authMiddleware, validate({ query: crateHistoryQuerySchema }), storeController.listCrateHistory);
router.get('/crates/pending', cratesGate, authMiddleware, storeController.listPendingCrateIntents);
router.post('/crates/:crateId/intent', cratesGate, authMiddleware, validate({ params: openCrateParamsSchema, body: crateIntentBodySchema }), storeController.createCrateIntent);
router.post('/crates/:crateId/open', cratesGate, authMiddleware, validate({ params: openCrateParamsSchema, body: openCrateBodySchema }), storeController.openCrate);

/**
 * GET /api/v1/store/bundles — the coin bundles with this member's price (Season 3).
 * POST /api/v1/store/bundles/:slug/purchase — buy one for coins (one charge per requestId).
 */
// Checked before sign-in: with Season 3 items off nothing else runs.
const bundlesGate: RequestHandler = (_req, _res, next) => next(bundlesOn() ? undefined : bundlesOff());
router.get('/bundles', bundlesGate, authMiddleware, storeController.listBundles);
router.post('/bundles/:slug/purchase', bundlesGate, authMiddleware, validate({ params: coinBundleParamsSchema, body: coinBundlePurchaseBodySchema }), storeController.purchaseBundle);

/**
 * GET /api/v1/store/wallet
 * Get authenticated user's wallet balances.
 */
router.get('/wallet', authMiddleware, storeController.getWallet);

/**
 * GET /api/v1/store/inventory
 * Get authenticated user's owned store inventory.
 */
router.get('/inventory', authMiddleware, storeController.getInventory);

/**
 * POST /api/v1/store/dev/grant-self
 * Development-only helper to grant self wallet funds quickly.
 * Only registered in non-prod environments.
 */
if (config.NODE_ENV !== 'prod') {
  router.post(
    '/dev/grant-self',
    authMiddleware,
    validate({ body: devGrantSelfBodySchema }),
    storeController.createDevSelfGrant
  );
}

/**
 * POST /api/v1/store/admin/adjustments
 * Apply manual admin adjustments with idempotency support.
 */
router.post(
  '/admin/adjustments',
  authMiddleware,
  requireRole('admin'),
  validate({ body: manualAdjustmentBodySchema }),
  storeController.createManualAdjustment
);

/**
 * GET /api/v1/store/admin/transactions
 * List immutable store transaction logs for reconciliation.
 */
router.get(
  '/admin/transactions',
  authMiddleware,
  requireRole('admin'),
  validate({ query: listStoreTransactionsQuerySchema }),
  storeController.listTransactions
);

/**
 * POST /api/v1/store/admin/reset-ticket-window
 * Clear a user's rolling 24h ticket-pack purchases so they can buy again.
 */
router.post(
  '/admin/reset-ticket-window',
  authMiddleware,
  requireRole('admin'),
  validate({ body: resetTicketWindowBodySchema }),
  storeController.resetTicketWindow
);

export const storeRoutes = router;
