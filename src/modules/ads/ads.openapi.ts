import '../../http/openapi/zod-init.js';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z, type ZodTypeAny } from 'zod';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint, type EndpointSpec } from '../../http/openapi/register-endpoint.js';
import * as s from './ads.schemas.js';
import { PROBLEM_CODES } from './ads.pricing.js';
import { CAMPAIGN_STATUSES, MEMBER_ROLES } from './ads.types.js';

const cents = z.number().int();
const day = z.string().describe('YYYY-MM-DD');
const range = z.object({ low: z.number(), high: z.number() });

const wallet = z.object({
  cashCents: cents, creditCents: cents, creditExpiresOn: day.nullable(), matchCapCents: cents, matchUsedCents: cents,
});
const advertiser = z.object({
  id: z.string().uuid(), name: z.string(), country: z.string().nullable(), industry: z.string(), website: z.string().nullable(),
  taxId: z.string().nullable(), status: z.enum(['pending', 'active', 'blocked']), creditExpiresOn: day.nullable(),
  createdAt: z.string(), verifiedAt: z.string().nullable(),
});
const creative = z.object({
  id: z.string().uuid(), advertiserId: z.string().uuid(), name: z.string(),
  spec: z.object({ text: z.string(), line: z.string(), bg: z.string(), fg: z.string() }).partial(),
  imageUrl: z.string().nullable(), status: z.enum(['draft', 'review', 'approved', 'rejected']), reviewNote: z.string().nullable(), createdAt: z.string(),
});
const line = z.object({ id: z.string().uuid(), placementId: z.string() });
const cell = z.object({
  placementId: z.string(), market: z.string(), cpmCents: cents.describe('Price per 1,000 viewable impressions, locked when the campaign was sent'),
  budgetCents: cents.describe('This cell\'s part of the budget'), plannedImpressions: z.number().int(),
  impressions: z.number().int().describe('Viewable impressions counted so far'), spentCents: cents,
});
const campaign = z.object({
  id: z.string().uuid(), advertiserId: z.string().uuid(), name: z.string(), goal: z.enum(['seen', 'moment', 'visit']),
  status: z.enum(CAMPAIGN_STATUSES), creativeId: z.string().uuid().nullable(),
  card: z.object({ headline: z.string(), line: z.string(), code: z.string(), url: z.string() }).partial(),
  markets: z.array(z.string()), startsOn: day.nullable(), endsOn: day.nullable(),
  budgetCents: cents, spentCents: cents.describe('Live while the campaign runs; final once it is settled'),
  creditCents: cents.describe('Part of the budget held from credit'), cashCents: cents.describe('Part of the budget held from cash'),
  impressions: z.number().int().describe('Viewable impressions counted so far'),
  plannedImpressions: z.number().int().describe('An estimate'), blendedCpmCents: cents, estimate: z.unknown().nullable(),
  reviewNote: z.string().nullable(), reviewedAt: z.string().nullable(), submittedAt: z.string().nullable(), settledAt: z.string().nullable(),
  pausedAt: z.string().nullable(),
  createdAt: z.string(), updatedAt: z.string(),
});
const campaignDetail = z.object({ campaign, lines: z.array(line), creative: creative.nullable(), estimate: z.unknown().nullable(), cells: z.array(cell) });
const topup = z.object({
  id: z.string().uuid(), advertiserId: z.string().uuid(), amountCents: cents, method: z.enum(['card', 'bank']),
  status: z.enum(['pending', 'paid', 'cancelled']), reference: z.string(), createdAt: z.string(), paidAt: z.string().nullable(),
});
const proposal = z.object({
  id: z.string().uuid(), leadId: z.string().uuid().nullable(), advertiserId: z.string().uuid(), title: z.string(), items: z.array(z.string()),
  priceCents: cents, state: z.enum(['sent', 'accepted', 'declined']), createdAt: z.string(), acceptedAt: z.string().nullable(),
});
const problem = z.object({ code: z.enum(PROBLEM_CODES), message: z.string(), placementId: z.string().optional(), market: z.string().optional() });
const quote = z.object({
  rows: z.array(z.object({
    placementId: z.string(), market: z.string(), cpmCents: cents, budgetCents: cents, boughtImpressions: z.number().int(),
    forecastImpressions: z.number().int(), openImpressions: z.number().int(), plannedImpressions: z.number().int(),
  })),
  budgetCents: cents, expectedSpendCents: cents, limited: z.boolean().describe('Less than 90% of the budget is expected to be spent; the rest would come back'),
  maxUsefulBudgetCents: cents, blendedCpmCents: cents, days: z.number().int(), impressions: range, people: range,
  dates: z.object({ minStart: day, maxEnd: day, minDays: z.number().int(), maxDays: z.number().int() }),
  problems: z.array(problem).describe('Why the campaign cannot be sent as it is; empty when it can'),
});
const slot = z.object({
  lineId: z.string().uuid(), campaignId: z.string().uuid(), brand: z.string(), text: z.string(), line: z.string(),
  bg: z.string(), fg: z.string(), imageUrl: z.string().nullable(),
});
const servedCard = z.object({
  lineId: z.string().uuid(), campaignId: z.string().uuid(), brand: z.string(), text: z.string(), bg: z.string(), fg: z.string(),
  imageUrl: z.string().nullable(), headline: z.string(), line: z.string(), code: z.string(), url: z.string(),
});
const serve = z.object({
  market: z.string().nullable(), loop: z.object({ slots: z.number().int(), seconds: z.number() }),
  boards: z.array(slot.nullable()), queue: servedCard.nullable(), result: servedCard.nullable(), home: servedCard.nullable(),
  daily: servedCard.nullable(), tifo: slot.nullable(),
  token: z.string().describe('Send back as `token` in POST /events. Signed, good for 6 hours, tied to `market`. Empty when nothing can be reported.'),
});
const keyed = z.array(z.object({ key: z.string(), impressions: z.number().int() }));
const keyedSpend = z.array(z.object({ key: z.string(), impressions: z.number().int(), spentCents: cents, cpmCents: cents.describe('The locked CPM; averaged by cell budget when the row has several cells') }));
const report = z.object({
  totals: z.object({ people: z.number().int(), impressions: z.number().int(), shows: z.number().int(), secondsInView: z.number().int(), clicks: z.number().int(), codeCopies: z.number().int() }),
  budgetCents: cents, spentCents: cents, remainingCents: cents, effectiveCpmCents: cents, plannedImpressions: z.number().int(),
  pace: z.object({ expectedByNow: z.number().int(), delivered: z.number().int(), state: z.enum(['ahead', 'on_track', 'behind', 'not_started', 'finished']) }),
  daysElapsed: z.number().int(), daysTotal: z.number().int(),
  daily: z.array(z.object({ day, impressions: z.number().int(), shows: z.number().int(), secondsInView: z.number().int(), clicks: z.number().int(), spendCents: cents.describe('That day\'s impressions at the cell CPMs, before the budget cap') })),
  byGame: keyed, byDevice: keyed, byMarket: keyedSpend, byPlacement: keyedSpend,
});
const catalogue = z.object({
  traffic: z.object({
    asOf: z.string(), visitors7: z.number(), visitors30: z.number(), views7: z.number(), views30: z.number(), perDay: z.number(), viewsPerDay: z.number(),
    daily: z.array(z.object({ date: day, visitors: z.number(), pageviews: z.number() })),
    countries: z.array(z.object({ market: z.string(), name: z.string(), visitors30: z.number(), visitors7: z.number() })),
  }),
  markets: z.array(z.object({ code: z.string(), name: z.string(), tier: z.number().int(), weekVisitors: z.number() })),
  placements: z.array(z.object({
    id: z.string(), name: z.string(), kind: z.enum(['board', 'card', 'custom']), mode: z.enum(['self', 'assist']),
    cpmCents: z.record(cents).describe('Price per 1,000 viewable impressions by market'), weeklyImpressions: z.record(z.number()),
  })),
  loop: z.unknown(), pricing: z.unknown(), credits: z.unknown(), estimate: z.unknown(),
});
const anyObject = z.object({}).passthrough();

export function registerAdsOpenApi(registry: OpenAPIRegistry): void {
  const named = <T extends ZodTypeAny>(name: string, schema: T): T => {
    const out = schema.openapi(name);
    registry.register(name, out);
    return out;
  };
  const Advertiser = named('AdsAdvertiser', advertiser);
  const Wallet = named('AdsWallet', wallet);
  const Creative = named('AdsCreative', creative);
  const CampaignDetail = named('AdsCampaignDetail', campaignDetail);
  const Quote = named('AdsQuote', quote);
  const Topup = named('AdsTopup', topup);
  const Proposal = named('AdsProposal', proposal);
  const Serve = named('AdsServe', serve);
  const Report = named('AdsReport', report);
  const Catalogue = named('AdsCatalogue', catalogue);

  const errors = (...codes: number[]): EndpointSpec['responses'] => Object.fromEntries(codes.map((code) => [code, {
    description: ({ 400: 'Bad request', 401: 'Not authenticated', 403: 'Not allowed', 404: 'Not found', 409: 'Conflict', 422: 'Invalid input', 503: 'Unavailable' } as Record<number, string>)[code] ?? 'Error',
    schema: errorResponseSchema,
  }]));
  const bearer = [{ bearerAuth: [] }];
  const add = (spec: Omit<EndpointSpec, 'tags'> & { tags?: string[] }) => registerEndpoint(registry, { tags: ['Ads'], ...spec });
  const member = (spec: Omit<EndpointSpec, 'tags' | 'security'>) => add({ ...spec, security: bearer, responses: { ...spec.responses, ...errors(401, 403, 404) } });
  const staff = (spec: Omit<EndpointSpec, 'tags' | 'security'>) => add({ ...spec, tags: ['Ads (staff)'], security: bearer, responses: { ...spec.responses, ...errors(401, 403) } });

  // ── public ──
  add({ method: 'get', path: '/api/v1/ads/public/catalogue', summary: 'Traffic, markets, placements and the price per 1,000 viewable impressions', responses: { 200: { description: 'Catalogue (cacheable for 5 minutes)', schema: Catalogue } } });
  add({ method: 'get', path: '/api/v1/ads/public/invites/{slug}', summary: 'What an invite page shows', pathParams: s.slugParamSchema,
    responses: { 200: { description: 'Invite', schema: z.object({ company: z.string(), market: z.string(), creditCents: cents, brand: anyObject }) }, ...errors(404) } });
  add({ method: 'post', path: '/api/v1/ads/public/leads', summary: 'Ask for something custom', body: s.leadBodySchema,
    responses: { 201: { description: 'Lead stored', schema: z.object({ id: z.string().uuid() }) }, ...errors(422) } });

  // ── serving ──
  add({ method: 'get', path: '/api/v1/ads/serve', summary: 'Sponsor creatives to show in the caller\'s market',
    description: 'Country from the request. `?country=XX` is honoured outside production only.', query: s.serveQuerySchema,
    responses: { 200: { description: 'What to show; null where the game shows its own panels', schema: Serve } } });
  add({ method: 'post', path: '/api/v1/ads/events', summary: 'Report viewable impressions, shows, time in view, clicks and code copies',
    description: 'No auth, rate-limited per IP, body up to 16 kB. Needs the `token` of the GET /serve answer the events follow. Always answers 204; anything invalid, unknown, expired, for another market or over the caps is ignored.', body: s.eventsBodySchema,
    responses: { 204: { description: 'Accepted (or ignored)' } } });

  // ── advertiser ──
  add({ method: 'get', path: '/api/v1/ads/me', summary: 'The signed-in user and their companies', security: bearer,
    responses: { 200: { description: 'Me', schema: z.object({ user: z.object({ id: z.string().uuid(), email: z.string().nullable() }), advertisers: z.array(z.object({ id: z.string().uuid(), name: z.string(), status: z.string(), role: z.enum(MEMBER_ROLES) })) }) }, ...errors(401, 403) } });
  add({ method: 'post', path: '/api/v1/ads/advertisers', summary: 'Create a company (pending until verified); the caller becomes its owner', security: bearer, body: s.createAdvertiserBodySchema,
    responses: { 201: { description: 'Advertiser', schema: Advertiser }, ...errors(401, 403, 409, 422) } });
  member({ method: 'get', path: '/api/v1/ads/advertisers/{aid}', summary: 'A company, the caller\'s role and the wallet', pathParams: s.aidParamSchema,
    responses: { 200: { description: 'Advertiser', schema: z.object({ advertiser: Advertiser, role: z.enum(MEMBER_ROLES), wallet: Wallet, pendingPilotCreditCents: cents.describe('The credit the business check will add; 0 once the company is checked') }) } } });
  member({ method: 'patch', path: '/api/v1/ads/advertisers/{aid}', summary: 'Edit a company (owner)', pathParams: s.aidParamSchema, body: s.patchAdvertiserBodySchema,
    responses: { 200: { description: 'Advertiser', schema: Advertiser }, ...errors(422) } });
  member({ method: 'get', path: '/api/v1/ads/advertisers/{aid}/creatives', summary: 'List creatives', pathParams: s.aidParamSchema,
    responses: { 200: { description: 'Creatives', schema: z.object({ creatives: z.array(Creative) }) } } });
  member({ method: 'post', path: '/api/v1/ads/advertisers/{aid}/creatives', summary: 'Add a creative (optional PNG/JPEG/WebP data URL up to 2 MB)', pathParams: s.aidParamSchema, body: s.createCreativeBodySchema,
    responses: { 201: { description: 'Creative', schema: Creative }, ...errors(400, 422) } });
  member({ method: 'post', path: '/api/v1/ads/advertisers/{aid}/quote', summary: 'Estimate for a budget, placements, countries and dates; `problems` lists what stops it from being sent', pathParams: s.aidParamSchema, body: s.quoteBodySchema,
    responses: { 200: { description: 'Quote', schema: Quote }, ...errors(422) } });
  member({ method: 'get', path: '/api/v1/ads/advertisers/{aid}/campaigns', summary: 'List campaigns with budget, spend and delivered impressions', pathParams: s.aidParamSchema,
    responses: { 200: { description: 'Campaigns', schema: z.object({ campaigns: z.array(campaign.extend({ lines: z.array(line) })) }) } } });
  member({ method: 'post', path: '/api/v1/ads/advertisers/{aid}/campaigns', summary: 'Create a draft campaign', pathParams: s.aidParamSchema, body: s.createCampaignBodySchema,
    responses: { 201: { description: 'Campaign', schema: CampaignDetail }, ...errors(409, 422) } });
  member({ method: 'get', path: '/api/v1/ads/campaigns/{cid}', summary: 'A campaign with its lines, creative, estimate and cells', pathParams: s.cidParamSchema,
    responses: { 200: { description: 'Campaign', schema: CampaignDetail } } });
  member({ method: 'patch', path: '/api/v1/ads/campaigns/{cid}', summary: 'Edit a draft (a rejected campaign becomes a draft again)', pathParams: s.cidParamSchema, body: s.patchCampaignBodySchema,
    responses: { 200: { description: 'Campaign', schema: CampaignDetail }, ...errors(409, 422) } });
  member({ method: 'post', path: '/api/v1/ads/campaigns/{cid}/submit', summary: 'Send for review: holds the whole budget and locks the CPMs',
    description: '422 codes: BUDGET_TOO_LOW, BUDGET_TOO_HIGH, START_TOO_SOON, END_TOO_FAR, TOO_SHORT, TOO_LONG, NO_INVENTORY (the first problem is the code; details.problems lists all, as in a quote). 409 codes: INSUFFICIENT_FUNDS (details.shortCents), PRICE_CHANGED (details.totalCents), ADVERTISER_NOT_VERIFIED.',
    pathParams: s.cidParamSchema, body: s.submitCampaignBodySchema,
    responses: { 200: { description: 'Campaign in review', schema: CampaignDetail }, ...errors(409, 422) } });
  for (const action of ['pause', 'resume', 'cancel'] as const) {
    member({ method: 'post', path: `/api/v1/ads/campaigns/{cid}/${action}`, summary: `${action[0].toUpperCase()}${action.slice(1)} a campaign${action === 'cancel' ? ' (before its first day the whole hold comes back; once it runs it is closed at once and the unspent budget comes back)' : ''}`,
      pathParams: s.cidParamSchema, responses: { 200: { description: 'Campaign', schema: CampaignDetail }, ...errors(409) } });
  }
  member({ method: 'get', path: '/api/v1/ads/campaigns/{cid}/report', summary: 'Delivery and spend report (`?format=csv` for the daily rows with a total row)', pathParams: s.cidParamSchema, query: s.reportQuerySchema,
    responses: { 200: { description: 'Report', schema: Report } } });
  member({ method: 'get', path: '/api/v1/ads/advertisers/{aid}/billing', summary: 'Wallet, ledger and top-ups', pathParams: s.aidParamSchema,
    responses: { 200: { description: 'Billing', schema: z.object({ wallet: Wallet, ledger: z.array(z.object({ id: z.string().uuid(), kind: z.string(), cashCents: cents, creditCents: cents, note: z.string(), campaignId: z.string().uuid().nullable(), createdAt: z.string() })), topups: z.array(Topup) }) } } });
  member({ method: 'post', path: '/api/v1/ads/advertisers/{aid}/topups', summary: 'Start a top-up by card (Stripe Checkout) or bank transfer', pathParams: s.aidParamSchema, body: s.topupBodySchema,
    responses: { 201: { description: 'Top-up; `checkoutUrl` for card', schema: z.object({ topup: Topup, checkoutUrl: z.string().optional() }) }, ...errors(409, 422, 503) } });
  member({ method: 'post', path: '/api/v1/ads/advertisers/{aid}/topups/{tid}/cancel', summary: 'Cancel a top-up that has not been paid', pathParams: s.topupParamSchema,
    responses: { 200: { description: 'Top-up (cancelled)', schema: z.object({ topup: Topup }) }, ...errors(409) } });
  member({ method: 'get', path: '/api/v1/ads/advertisers/{aid}/members', summary: 'Members (and, for owners, open invitations)', pathParams: s.aidParamSchema,
    responses: { 200: { description: 'Members', schema: z.object({ members: z.array(z.object({ userId: z.string().uuid(), email: z.string().nullable(), name: z.string().nullable(), role: z.enum(MEMBER_ROLES), createdAt: z.string() })), invites: z.array(z.object({ id: z.string().uuid(), email: z.string(), role: z.enum(MEMBER_ROLES), expiresAt: z.string() })) }) } } });
  member({ method: 'post', path: '/api/v1/ads/advertisers/{aid}/members/invite', summary: 'Invite a member by email (owner)', pathParams: s.aidParamSchema, body: s.memberInviteBodySchema,
    responses: { 201: { description: 'Invitation sent', schema: z.object({ id: z.string().uuid(), email: z.string(), role: z.enum(MEMBER_ROLES), expiresAt: z.string() }) }, ...errors(409, 422) } });
  add({ method: 'post', path: '/api/v1/ads/member-invites/accept', summary: 'Accept an invitation (the signed-in account must own the invited address)', security: bearer, body: s.acceptInviteBodySchema,
    responses: { 200: { description: 'Joined', schema: z.object({ advertiser: z.object({ id: z.string().uuid(), name: z.string(), status: z.string(), role: z.enum(MEMBER_ROLES) }) }) }, ...errors(401, 403, 404, 409) } });
  member({ method: 'delete', path: '/api/v1/ads/advertisers/{aid}/members/{userId}', summary: 'Remove a member (owner), or leave', pathParams: s.memberParamSchema,
    responses: { 204: { description: 'Removed' }, ...errors(409) } });
  member({ method: 'get', path: '/api/v1/ads/advertisers/{aid}/proposals', summary: 'Proposals sent to this company', pathParams: s.aidParamSchema,
    responses: { 200: { description: 'Proposals', schema: z.object({ proposals: z.array(Proposal) }) } } });
  member({ method: 'get', path: '/api/v1/ads/advertisers/{aid}/leads', summary: 'This company\'s custom-deal requests', pathParams: s.aidParamSchema,
    responses: { 200: { description: 'Requests', schema: z.object({ leads: z.array(z.object({ id: z.string().uuid(), company: z.string(), email: z.string(), wants: z.array(z.string()), budget: z.string(), notes: z.string(), stage: z.enum(['new', 'proposal', 'won', 'lost']), createdAt: z.string() })) }) } } });
  member({ method: 'post', path: '/api/v1/ads/advertisers/{aid}/leads', summary: 'Ask for a custom deal as this company', pathParams: s.aidParamSchema, body: s.leadBodySchema,
    responses: { 201: { description: 'Request', schema: z.object({ id: z.string().uuid() }) }, ...errors(409, 422) } });
  member({ method: 'post', path: '/api/v1/ads/proposals/{pid}/accept', summary: 'Accept a proposal and pay it from the balance', pathParams: s.pidParamSchema,
    responses: { 200: { description: 'Proposal', schema: Proposal }, ...errors(409) } });

  // ── staff ──
  staff({ method: 'get', path: '/api/v1/admin/ads/overview', summary: 'Held budgets, spend of the last 30 days, board sell-through, queue, leads, advertisers',
    responses: { 200: { description: 'Overview', schema: z.object({ bookedCents: cents, spentCents30: cents, boardSellThrough: z.number(), queueCount: z.number().int(), newLeads: z.number().int(), advertisers: z.number().int() }) } } });
  staff({ method: 'get', path: '/api/v1/admin/ads/queue', summary: 'Campaigns in review',
    responses: { 200: { description: 'Queue', schema: z.object({ campaigns: z.array(z.object({ campaign, advertiser: z.object({ id: z.string().uuid(), name: z.string(), status: z.string() }), lines: z.array(line), creative: Creative.nullable(), budgetCents: cents, startsOn: day.nullable(), endsOn: day.nullable(), plannedImpressions: z.number().int(), blendedCpmCents: cents, limited: z.boolean(), cells: z.array(cell) })) }) } } });
  staff({ method: 'post', path: '/api/v1/admin/ads/campaigns/{cid}/approve', summary: 'Approve a campaign', pathParams: s.cidParamSchema,
    responses: { 200: { description: 'Campaign', schema: CampaignDetail }, ...errors(404, 409) } });
  staff({ method: 'post', path: '/api/v1/admin/ads/campaigns/{cid}/reject', summary: 'Reject a campaign: the held money is released', pathParams: s.cidParamSchema, body: s.rejectBodySchema,
    responses: { 200: { description: 'Campaign', schema: CampaignDetail }, ...errors(404, 409, 422) } });
  staff({ method: 'get', path: '/api/v1/admin/ads/inventory', summary: 'Forecast and planned viewable impressions per market for the next 8 weeks', query: s.inventoryQuerySchema,
    responses: { 200: { description: 'Inventory', schema: z.object({ weeks: z.array(day), rows: z.array(z.object({ market: z.string(), name: z.string(), cpmCents: cents, forecast: z.array(z.number().int()), planned: z.array(z.number().int()) })) }) }, ...errors(404) } });
  staff({ method: 'get', path: '/api/v1/admin/ads/advertisers', summary: 'Advertisers with status, market, held budgets, spend and balance',
    responses: { 200: { description: 'Advertisers', schema: z.object({ advertisers: z.array(advertiser.extend({ market: z.string().nullable(), ownerEmail: z.string().nullable(), bookedCents: cents, spentCents: cents, pendingPilotCreditCents: cents, balance: z.object({ cashCents: cents, creditCents: cents }) })) }) } } });
  staff({ method: 'post', path: '/api/v1/admin/ads/advertisers/{aid}/verify', summary: 'Pass the business check: active, pilot credit released once', pathParams: s.aidParamSchema,
    responses: { 200: { description: 'Advertiser', schema: Advertiser }, ...errors(404) } });
  staff({ method: 'post', path: '/api/v1/admin/ads/advertisers/{aid}/credit', summary: 'Grant goodwill credit', pathParams: s.aidParamSchema, body: s.creditBodySchema,
    responses: { 200: { description: 'Advertiser; `credited` is false when this `key` was already used', schema: advertiser.extend({ credited: z.boolean() }) }, ...errors(404, 422) } });
  staff({ method: 'post', path: '/api/v1/admin/ads/advertisers/{aid}/block', summary: 'Block an advertiser', pathParams: s.aidParamSchema,
    responses: { 200: { description: 'Advertiser', schema: Advertiser }, ...errors(404) } });
  staff({ method: 'post', path: '/api/v1/admin/ads/advertisers/{aid}/unblock', summary: 'Lift a block (back to active if verified before, else pending)', pathParams: s.aidParamSchema,
    responses: { 200: { description: 'Advertiser', schema: Advertiser }, ...errors(404) } });
  staff({ method: 'get', path: '/api/v1/admin/ads/invites', summary: 'Invite links', responses: { 200: { description: 'Invites', schema: z.object({ invites: z.array(anyObject) }) } } });
  staff({ method: 'post', path: '/api/v1/admin/ads/invites', summary: 'Make an invite link', body: s.createInviteBodySchema,
    responses: { 201: { description: 'Invite', schema: z.object({ slug: z.string(), url: z.string() }) }, ...errors(422) } });
  staff({ method: 'get', path: '/api/v1/admin/ads/leads', summary: 'Leads', responses: { 200: { description: 'Leads', schema: z.object({ leads: z.array(anyObject) }) } } });
  staff({ method: 'patch', path: '/api/v1/admin/ads/leads/{id}', summary: 'Move a lead to another stage', pathParams: s.idParamSchema, body: s.patchLeadBodySchema,
    responses: { 200: { description: 'Lead', schema: z.object({ id: z.string().uuid(), stage: z.string() }) }, ...errors(404, 422) } });
  staff({ method: 'post', path: '/api/v1/admin/ads/proposals', summary: 'Send a proposal to an advertiser', body: s.createProposalBodySchema,
    responses: { 201: { description: 'Proposal', schema: Proposal }, ...errors(422) } });
  staff({ method: 'get', path: '/api/v1/admin/ads/topups', summary: 'Top-ups, optionally by status', query: s.topupsQuerySchema,
    responses: { 200: { description: 'Top-ups', schema: z.object({ topups: z.array(topup.extend({ advertiserName: z.string() })) }) } } });
  staff({ method: 'post', path: '/api/v1/admin/ads/topups/{id}/mark-paid', summary: 'Confirm a bank transfer (idempotent)', pathParams: s.idParamSchema,
    responses: { 200: { description: 'Top-up', schema: z.object({ topup: Topup, credited: z.boolean(), matchCents: cents }) }, ...errors(404, 409) } });
  staff({ method: 'get', path: '/api/v1/admin/ads/rate-card', summary: 'Placements, markets, settings and inventory',
    responses: { 200: { description: 'Rate card', schema: z.object({ placements: z.array(anyObject), markets: z.array(anyObject), settings: anyObject, inventory: anyObject }) } } });
  staff({ method: 'put', path: '/api/v1/admin/ads/rate-card', summary: 'Edit CPMs, tiers, what is on sale, and settings (loop, pricing, pacing, credits, estimate, blockedIndustries)', body: s.putRateCardBodySchema,
    responses: { 200: { description: 'Rate card', schema: z.object({ placements: z.array(anyObject), markets: z.array(anyObject), settings: anyObject, inventory: anyObject }) }, ...errors(422) } });
}
