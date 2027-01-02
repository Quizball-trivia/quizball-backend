import { Router } from 'express';
import { validate } from '../middleware/validate.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/require-role.js';
import { adsController, adsSchemas as s } from '../../modules/ads/index.js';

// Staff side of QuizBall Ads (CMS): review orders, verify advertisers, confirm bank transfers, edit the rate card.
const router = Router();

router.use(authMiddleware, requireRole('admin'));

router.get('/overview', adsController.adminOverview);
router.get('/queue', adsController.adminQueue);
router.post('/campaigns/:cid/approve', validate({ params: s.cidParamSchema }), adsController.adminApprove);
router.post('/campaigns/:cid/reject', validate({ params: s.cidParamSchema, body: s.rejectBodySchema }), adsController.adminReject);
router.get('/inventory', validate({ query: s.inventoryQuerySchema }), adsController.adminInventory);

router.get('/advertisers', adsController.adminAdvertisers);
router.post('/advertisers/:aid/verify', validate({ params: s.aidParamSchema }), adsController.adminVerify);
router.post('/advertisers/:aid/credit', validate({ params: s.aidParamSchema, body: s.creditBodySchema }), adsController.adminCredit);
router.post('/advertisers/:aid/block', validate({ params: s.aidParamSchema }), adsController.adminBlock);
router.post('/advertisers/:aid/unblock', validate({ params: s.aidParamSchema }), adsController.adminUnblock);

router.get('/invites', adsController.adminInvites);
router.post('/invites', validate({ body: s.createInviteBodySchema }), adsController.adminCreateInvite);

router.get('/leads', adsController.adminLeads);
router.patch('/leads/:id', validate({ params: s.idParamSchema, body: s.patchLeadBodySchema }), adsController.adminPatchLead);
router.post('/proposals', validate({ body: s.createProposalBodySchema }), adsController.adminCreateProposal);

router.get('/topups', validate({ query: s.topupsQuerySchema }), adsController.adminTopups);
router.post('/topups/:id/mark-paid', validate({ params: s.idParamSchema }), adsController.adminMarkTopupPaid);

router.get('/rate-card', adsController.adminRateCard);
router.put('/rate-card', validate({ body: s.putRateCardBodySchema }), adsController.adminPutRateCard);

export const adminAdsRoutes = router;
