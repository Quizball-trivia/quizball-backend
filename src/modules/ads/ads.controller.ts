import type { NextFunction, Request, Response } from 'express';
import { AuthenticationError, AuthorizationError } from '../../core/errors.js';
import { bucketIp } from '../../core/ip-bucket.js';
import { localCountry } from '../../core/local-country.js';
import { resolveTrustedClientIp } from '../../http/client-ip.js';
import { isGuestUser } from '../users/capabilities.js';
import { adsAccounts } from './ads.accounts.js';
import { adsAdmin } from './ads.admin.js';
import { adsBilling } from './ads.billing.js';
import { adsCampaigns, reportCsv } from './ads.campaigns.js';
import { adsCatalogue } from './ads.catalogue.js';
import { isProduction } from './ads.config.js';
import * as s from './ads.schemas.js';
import { adsServe } from './ads.serve.js';
import type { z } from 'zod';

/** Advertiser routes are for full accounts: a guest (an account-less friend-room visitor) is refused. */
export function requireAdsAccount(req: Request, _res: Response, next: NextFunction): void {
  if (!req.user) return next(new AuthenticationError('Missing auth token'));
  if (isGuestUser(req.user)) return next(new AuthorizationError('Sign in with a full account to use QuizBall Ads'));
  next();
}

const me = (req: Request) => ({ id: req.user!.id, email: req.user!.email ?? null });
const params = <T extends z.ZodTypeAny>(req: Request, _schema: T) => req.validated.params as z.infer<T>;
const body = <T extends z.ZodTypeAny>(req: Request, _schema: T) => req.validated.body as z.infer<T>;

/** The caller's address, for rate limits and the per-address delivery caps (an IPv6 address counts as its /64). */
export function adsClientAddress(req: Request): string {
  return bucketIp(resolveTrustedClientIp(req) ?? req.ip);
}

/**
 * The caller's country, from memory only: the edge's country header, else the bundled country table. Never an
 * outbound lookup, because every match asks. Unknown is fine: it is served as "every other country".
 * `?country=XX` overrides it outside production only, for testing.
 */
function countryOf(req: Request): string | null {
  const asked = typeof req.query.country === 'string' && /^[A-Za-z]{2}$/.test(req.query.country) ? req.query.country.toUpperCase() : null;
  if (asked && !isProduction()) return asked;
  const edge = req.headers['cf-ipcountry'];
  if (typeof edge === 'string' && /^[A-Za-z]{2}$/.test(edge) && edge.toUpperCase() !== 'XX') return edge.toUpperCase();
  return localCountry(resolveTrustedClientIp(req));
}

/** HTTP ↔ service for QuizBall Ads. No business logic. */
export const adsController = {
  // ── public ──
  async catalogue(_req: Request, res: Response): Promise<void> {
    res.set('Cache-Control', 'public, max-age=300');
    res.json(await adsCatalogue.get());
  },
  async invite(req: Request, res: Response): Promise<void> {
    res.json(await adsAccounts.openInvite(params(req, s.slugParamSchema).slug));
  },
  async lead(req: Request, res: Response): Promise<void> {
    res.status(201).json(await adsAccounts.createLead(body(req, s.leadBodySchema)));
  },

  // ── serving ──
  async serve(req: Request, res: Response): Promise<void> {
    res.set('Cache-Control', 'private, no-store');
    res.json(await adsServe.serve(countryOf(req)));
  },
  /** Always 204: a malformed or unknown report is dropped without a word. */
  async events(req: Request, res: Response): Promise<void> {
    const parsed = s.eventsBodySchema.safeParse(req.body);
    if (parsed.success) await adsServe.recordEvents(parsed.data, adsClientAddress(req));
    res.status(204).end();
  },

  // ── advertiser ──
  async me(req: Request, res: Response): Promise<void> {
    res.json(await adsAccounts.me(me(req)));
  },
  async createAdvertiser(req: Request, res: Response): Promise<void> {
    res.status(201).json(await adsAccounts.create(req.user!.id, body(req, s.createAdvertiserBodySchema)));
  },
  async getAdvertiser(req: Request, res: Response): Promise<void> {
    res.json(await adsAccounts.get(req.user!.id, params(req, s.aidParamSchema).aid));
  },
  async patchAdvertiser(req: Request, res: Response): Promise<void> {
    res.json(await adsAccounts.patch(req.user!.id, params(req, s.aidParamSchema).aid, body(req, s.patchAdvertiserBodySchema)));
  },
  async listCreatives(req: Request, res: Response): Promise<void> {
    res.json(await adsAccounts.listCreatives(req.user!.id, params(req, s.aidParamSchema).aid));
  },
  async createCreative(req: Request, res: Response): Promise<void> {
    res.status(201).json(await adsAccounts.createCreative(req.user!.id, params(req, s.aidParamSchema).aid, body(req, s.createCreativeBodySchema)));
  },
  async quote(req: Request, res: Response): Promise<void> {
    res.json(await adsCampaigns.quote(req.user!.id, params(req, s.aidParamSchema).aid, body(req, s.quoteBodySchema)));
  },
  async listCampaigns(req: Request, res: Response): Promise<void> {
    res.json(await adsCampaigns.list(req.user!.id, params(req, s.aidParamSchema).aid));
  },
  async createCampaign(req: Request, res: Response): Promise<void> {
    res.status(201).json(await adsCampaigns.create(req.user!.id, params(req, s.aidParamSchema).aid, body(req, s.createCampaignBodySchema)));
  },
  async patchCampaign(req: Request, res: Response): Promise<void> {
    res.json(await adsCampaigns.patch(req.user!.id, params(req, s.cidParamSchema).cid, body(req, s.patchCampaignBodySchema)));
  },
  async getCampaign(req: Request, res: Response): Promise<void> {
    res.json(await adsCampaigns.get(req.user!.id, params(req, s.cidParamSchema).cid));
  },
  async submitCampaign(req: Request, res: Response): Promise<void> {
    const { expectedTotalCents } = body(req, s.submitCampaignBodySchema);
    res.json(await adsCampaigns.submit(req.user!.id, params(req, s.cidParamSchema).cid, expectedTotalCents));
  },
  async pauseCampaign(req: Request, res: Response): Promise<void> {
    res.json(await adsCampaigns.pause(req.user!.id, params(req, s.cidParamSchema).cid));
  },
  async resumeCampaign(req: Request, res: Response): Promise<void> {
    res.json(await adsCampaigns.resume(req.user!.id, params(req, s.cidParamSchema).cid));
  },
  async cancelCampaign(req: Request, res: Response): Promise<void> {
    res.json(await adsCampaigns.cancel(req.user!.id, params(req, s.cidParamSchema).cid));
  },
  async report(req: Request, res: Response): Promise<void> {
    const { cid } = params(req, s.cidParamSchema);
    const report = await adsCampaigns.report(req.user!.id, cid);
    if ((req.validated.query as z.infer<typeof s.reportQuerySchema>).format === 'csv') {
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', `attachment; filename="quizball-ads-${cid}.csv"`);
      res.send(reportCsv(report.daily));
      return;
    }
    res.json(report);
  },
  async billing(req: Request, res: Response): Promise<void> {
    res.json(await adsBilling.view(req.user!.id, params(req, s.aidParamSchema).aid));
  },
  async cancelTopup(req: Request, res: Response): Promise<void> {
    const { aid, tid } = params(req, s.topupParamSchema);
    res.json(await adsBilling.cancelTopup(req.user!.id, aid, tid));
  },
  async createTopup(req: Request, res: Response): Promise<void> {
    res.status(201).json(await adsBilling.createTopup(me(req), params(req, s.aidParamSchema).aid, body(req, s.topupBodySchema)));
  },
  async listMembers(req: Request, res: Response): Promise<void> {
    res.json(await adsAccounts.listMembers(req.user!.id, params(req, s.aidParamSchema).aid));
  },
  async inviteMember(req: Request, res: Response): Promise<void> {
    res.status(201).json(await adsAccounts.inviteMember(req.user!.id, params(req, s.aidParamSchema).aid, body(req, s.memberInviteBodySchema)));
  },
  async acceptInvite(req: Request, res: Response): Promise<void> {
    res.json(await adsAccounts.acceptInvite(me(req), body(req, s.acceptInviteBodySchema).token));
  },
  async removeMember(req: Request, res: Response): Promise<void> {
    const { aid, userId } = params(req, s.memberParamSchema);
    await adsAccounts.removeMember(req.user!.id, aid, userId);
    res.status(204).end();
  },
  async listProposals(req: Request, res: Response): Promise<void> {
    res.json(await adsBilling.listProposals(req.user!.id, params(req, s.aidParamSchema).aid));
  },
  async listLeads(req: Request, res: Response): Promise<void> {
    res.json(await adsAccounts.listOwnLeads(req.user!.id, params(req, s.aidParamSchema).aid));
  },
  async createLead(req: Request, res: Response): Promise<void> {
    res.status(201).json(await adsAccounts.createOwnLead(req.user!.id, params(req, s.aidParamSchema).aid, body(req, s.leadBodySchema)));
  },
  async acceptProposal(req: Request, res: Response): Promise<void> {
    res.json(await adsBilling.acceptProposal(req.user!.id, params(req, s.pidParamSchema).pid));
  },

  // ── staff ──
  async adminOverview(_req: Request, res: Response): Promise<void> {
    res.json(await adsAdmin.overview());
  },
  async adminQueue(_req: Request, res: Response): Promise<void> {
    res.json(await adsCampaigns.queue());
  },
  async adminApprove(req: Request, res: Response): Promise<void> {
    res.json(await adsCampaigns.approve(req.user!.id, params(req, s.cidParamSchema).cid));
  },
  async adminReject(req: Request, res: Response): Promise<void> {
    res.json(await adsCampaigns.reject(req.user!.id, params(req, s.cidParamSchema).cid, body(req, s.rejectBodySchema).reason));
  },
  async adminInventory(req: Request, res: Response): Promise<void> {
    res.json(await adsAdmin.inventory((req.validated.query as z.infer<typeof s.inventoryQuerySchema>).placement));
  },
  async adminAdvertisers(_req: Request, res: Response): Promise<void> {
    res.json(await adsAdmin.advertisers());
  },
  async adminVerify(req: Request, res: Response): Promise<void> {
    res.json(await adsAdmin.verify(req.user!.id, params(req, s.aidParamSchema).aid));
  },
  async adminCredit(req: Request, res: Response): Promise<void> {
    const { amountCents, note, key } = body(req, s.creditBodySchema);
    res.json(await adsAdmin.credit(req.user!.id, params(req, s.aidParamSchema).aid, amountCents, note, new Date(), key));
  },
  async adminUnblock(req: Request, res: Response): Promise<void> {
    res.json(await adsAdmin.unblock(params(req, s.aidParamSchema).aid));
  },
  async adminBlock(req: Request, res: Response): Promise<void> {
    res.json(await adsAdmin.block(params(req, s.aidParamSchema).aid));
  },
  async adminInvites(_req: Request, res: Response): Promise<void> {
    res.json(await adsAdmin.invites());
  },
  async adminCreateInvite(req: Request, res: Response): Promise<void> {
    res.status(201).json(await adsAdmin.createInvite(req.user!.id, body(req, s.createInviteBodySchema)));
  },
  async adminLeads(_req: Request, res: Response): Promise<void> {
    res.json(await adsAdmin.leads());
  },
  async adminPatchLead(req: Request, res: Response): Promise<void> {
    res.json(await adsAdmin.setLeadStage(params(req, s.idParamSchema).id, body(req, s.patchLeadBodySchema).stage));
  },
  async adminCreateProposal(req: Request, res: Response): Promise<void> {
    res.status(201).json(await adsAdmin.createProposal(req.user!.id, body(req, s.createProposalBodySchema)));
  },
  async adminTopups(req: Request, res: Response): Promise<void> {
    res.json(await adsAdmin.topups((req.validated.query as z.infer<typeof s.topupsQuerySchema>).status));
  },
  async adminMarkTopupPaid(req: Request, res: Response): Promise<void> {
    res.json(await adsAdmin.markTopupPaid(req.user!.id, params(req, s.idParamSchema).id));
  },
  async adminRateCard(_req: Request, res: Response): Promise<void> {
    res.json(await adsAdmin.rateCard());
  },
  async adminPutRateCard(req: Request, res: Response): Promise<void> {
    res.json(await adsAdmin.putRateCard(req.user!.id, body(req, s.putRateCardBodySchema)));
  },
};
