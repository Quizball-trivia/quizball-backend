import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { validate } from '../middleware/validate.js';
import { authMiddleware } from '../middleware/auth.js';
import { adsController, requireAdsAccount, adsSchemas as s } from '../../modules/ads/index.js';

/**
 * QuizBall Ads at /api/v1/ads: the public catalogue and the advertiser API.
 * Staff routes are in admin-ads.routes.ts.
 */
const router = Router();

const limited = (windowMs: number, max: number, message: string) => rateLimit({
  windowMs,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  message: { code: 'RATE_LIMIT_EXCEEDED', message, details: null, request_id: null },
});

/** Creative uploads per signed-in account per hour, successful or not. */
const creativeUploads = rateLimit({
  windowMs: 60 * 60_000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id ?? req.ip ?? 'unknown',
  message: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many uploads, please try again later', details: null, request_id: null },
});

// ── public, no auth ──
router.get('/public/catalogue', adsController.catalogue);
router.get('/public/invites/:slug', limited(60_000, 60, 'Too many requests, please try again later'), validate({ params: s.slugParamSchema }), adsController.invite);
// Relays to email: a handful per 10 minutes per IP is plenty.
router.post('/public/leads', limited(10 * 60_000, 5, 'Too many requests, please try again later'), validate({ body: s.leadBodySchema }), adsController.lead);

// GET /serve and POST /events are in ads-delivery.routes.ts: mounted ahead of the global rate limiter, with their own.

// ── advertiser: a signed-in, non-guest account; access to a company is an ads.members row ──
router.use(authMiddleware, requireAdsAccount);

router.get('/me', adsController.me);
router.post('/advertisers', limited(60 * 60_000, 20, 'Too many requests, please try again later'), validate({ body: s.createAdvertiserBodySchema }), adsController.createAdvertiser);
router.get('/advertisers/:aid', validate({ params: s.aidParamSchema }), adsController.getAdvertiser);
router.patch('/advertisers/:aid', validate({ params: s.aidParamSchema, body: s.patchAdvertiserBodySchema }), adsController.patchAdvertiser);

router.get('/advertisers/:aid/creatives', validate({ params: s.aidParamSchema }), adsController.listCreatives);
// Each upload is decoded and re-encoded: kept slow per account, and a file that fails to decode counts like any other.
router.post('/advertisers/:aid/creatives', creativeUploads, validate({ params: s.aidParamSchema, body: s.createCreativeBodySchema }), adsController.createCreative);

router.post('/advertisers/:aid/quote', validate({ params: s.aidParamSchema, body: s.quoteBodySchema }), adsController.quote);
router.get('/advertisers/:aid/campaigns', validate({ params: s.aidParamSchema }), adsController.listCampaigns);
router.post('/advertisers/:aid/campaigns', validate({ params: s.aidParamSchema, body: s.createCampaignBodySchema }), adsController.createCampaign);

router.get('/campaigns/:cid', validate({ params: s.cidParamSchema }), adsController.getCampaign);
router.patch('/campaigns/:cid', validate({ params: s.cidParamSchema, body: s.patchCampaignBodySchema }), adsController.patchCampaign);
router.post('/campaigns/:cid/submit', validate({ params: s.cidParamSchema, body: s.submitCampaignBodySchema }), adsController.submitCampaign);
router.post('/campaigns/:cid/pause', validate({ params: s.cidParamSchema }), adsController.pauseCampaign);
router.post('/campaigns/:cid/resume', validate({ params: s.cidParamSchema }), adsController.resumeCampaign);
router.post('/campaigns/:cid/cancel', validate({ params: s.cidParamSchema }), adsController.cancelCampaign);
router.get('/campaigns/:cid/report', validate({ params: s.cidParamSchema, query: s.reportQuerySchema }), adsController.report);

router.get('/advertisers/:aid/billing', validate({ params: s.aidParamSchema }), adsController.billing);
router.post('/advertisers/:aid/topups', limited(60 * 60_000, 30, 'Too many top-up requests, please try again later'), validate({ params: s.aidParamSchema, body: s.topupBodySchema }), adsController.createTopup);
router.post('/advertisers/:aid/topups/:tid/cancel', validate({ params: s.topupParamSchema }), adsController.cancelTopup);

router.get('/advertisers/:aid/members', validate({ params: s.aidParamSchema }), adsController.listMembers);
// Sends an email to an address the caller chooses: kept slow.
router.post('/advertisers/:aid/members/invite', limited(60 * 60_000, 20, 'Too many invitations, please try again later'), validate({ params: s.aidParamSchema, body: s.memberInviteBodySchema }), adsController.inviteMember);
router.post('/member-invites/accept', limited(10 * 60_000, 30, 'Too many requests, please try again later'), validate({ body: s.acceptInviteBodySchema }), adsController.acceptInvite);
router.delete('/advertisers/:aid/members/:userId', validate({ params: s.memberParamSchema }), adsController.removeMember);

router.get('/advertisers/:aid/proposals', validate({ params: s.aidParamSchema }), adsController.listProposals);
// A signed-in company's custom-deal requests: the public lead form, tied to its account so it can follow them.
router.get('/advertisers/:aid/leads', validate({ params: s.aidParamSchema }), adsController.listLeads);
router.post('/advertisers/:aid/leads', limited(10 * 60_000, 5, 'Too many requests, please try again later'), validate({ params: s.aidParamSchema, body: s.leadBodySchema }), adsController.createLead);
router.post('/proposals/:pid/accept', validate({ params: s.pidParamSchema }), adsController.acceptProposal);

export const adsRoutes = router;
