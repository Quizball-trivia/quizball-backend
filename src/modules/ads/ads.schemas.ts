import { z } from 'zod';
import { isDay } from './ads.weeks.js';
import { MAX_BUDGET_CENTS, settingSchemas } from './ads.rate-card.js';
import { MEMBER_ROLES } from './ads.types.js';

const uuid = z.string().uuid();
const marketCode = z.string().regex(/^[a-z]{2,3}$/);
const placementId = z.string().regex(/^[a-z]{2,16}$/);
const colour = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'A colour is written like #1A2B3C');
const text = (max: number) => z.string().trim().max(max);
const requiredText = (max: number) => z.string().trim().min(1).max(max);
const httpsUrl = z.string().trim().max(300).url().refine((v) => /^https?:\/\//i.test(v), 'A link starts with https://');
const day = z.string().refine(isDay, 'A date is written YYYY-MM-DD');
/** Limits on the budget and the dates come from the rate card: a quote lists what breaks them, a submit refuses. */
const budgetCents = z.number().int().min(0).max(MAX_BUDGET_CENTS);

export const aidParamSchema = z.object({ aid: uuid });
export const cidParamSchema = z.object({ cid: uuid });
export const pidParamSchema = z.object({ pid: uuid });
export const idParamSchema = z.object({ id: uuid });
export const topupParamSchema = z.object({ aid: uuid, tid: uuid });
export const memberParamSchema = z.object({ aid: uuid, userId: uuid });
export const slugParamSchema = z.object({ slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$/) });

// ── public ──
export const leadBodySchema = z.object({
  company: requiredText(120),
  email: z.string().trim().toLowerCase().email().max(254),
  wants: z.array(requiredText(40)).max(12).default([]),
  budget: text(80).default(''),
  notes: text(2000).default(''),
}).strict();
export type LeadBody = z.infer<typeof leadBodySchema>;

// ── serving ──
export const serveQuerySchema = z.object({ country: z.string().regex(/^[A-Za-z]{2}$/).optional() });

export const eventsBodySchema = z.object({
  /** The `token` of the GET /serve answer these events follow. */
  token: z.string().min(20).max(160),
  viewer: z.string().min(8).max(64).regex(/^[\w.:-]+$/),
  session: z.string().min(8).max(64).regex(/^[\w.:-]+$/),
  game: z.string().max(32),
  device: z.enum(['phone', 'computer', 'tablet']),
  events: z.array(z.object({
    lineId: uuid,
    type: z.enum(['impression', 'show', 'time', 'click', 'code']),
    value: z.number().finite().optional(),
  })).min(1).max(40),
});
export type EventsBody = z.infer<typeof eventsBodySchema>;

// ── advertiser ──
export const createAdvertiserBodySchema = z.object({
  name: requiredText(120),
  country: z.string().regex(/^[A-Za-z]{2}$/).transform((v) => v.toUpperCase()),
  industry: z.string().trim().toLowerCase().regex(/^[a-z0-9_-]{1,40}$/),
  website: httpsUrl.optional(),
  inviteSlug: slugParamSchema.shape.slug.optional(),
}).strict();
export type CreateAdvertiserBody = z.infer<typeof createAdvertiserBodySchema>;

export const patchAdvertiserBodySchema = z.object({
  name: requiredText(120).optional(),
  website: httpsUrl.nullable().optional(),
  taxId: text(60).nullable().optional(),
}).strict();
export type PatchAdvertiserBody = z.infer<typeof patchAdvertiserBodySchema>;

export const creativeSpecSchema = z.object({
  text: text(24).default(''),
  line: text(70).default(''),
  bg: colour.default('#0B1F3A'),
  fg: colour.default('#FFFFFF'),
}).strict();

/** 2 MB of image is about 2.8 M base64 characters. */
export const MAX_CREATIVE_DATA_URL = 2_900_000;
export const createCreativeBodySchema = z.object({
  name: requiredText(80),
  spec: creativeSpecSchema,
  imageDataUrl: z.string().max(MAX_CREATIVE_DATA_URL).optional(),
}).strict();
export type CreateCreativeBody = z.infer<typeof createCreativeBodySchema>;

export const lineSchema = z.object({ placementId }).strict();
const lines = z.array(lineSchema).max(12);
const markets = z.array(marketCode).max(40);

export const quoteBodySchema = z.object({
  lines: lines.default([]),
  markets: markets.default([]),
  startsOn: day.nullable().default(null),
  endsOn: day.nullable().default(null),
  budgetCents: budgetCents.default(0),
}).strict();
export type QuoteBody = z.infer<typeof quoteBodySchema>;

export const campaignCardSchema = z.object({
  headline: text(40).default(''),
  line: text(70).default(''),
  code: text(24).default(''),
  url: httpsUrl.or(z.literal('')).default(''),
}).strict();

const campaignFields = {
  name: requiredText(120),
  goal: z.enum(['seen', 'moment', 'visit']),
  lines,
  markets,
  startsOn: day.nullable(),
  endsOn: day.nullable(),
  budgetCents,
  creativeId: uuid.nullable(),
  card: campaignCardSchema,
};
export const createCampaignBodySchema = z.object({
  ...campaignFields,
  goal: campaignFields.goal.default('seen'),
  lines: lines.default([]),
  markets: markets.default([]),
  startsOn: day.nullable().default(null),
  endsOn: day.nullable().default(null),
  budgetCents: budgetCents.default(0),
  creativeId: uuid.nullable().default(null),
  card: campaignCardSchema.default({}),
}).strict();
export type CreateCampaignBody = z.infer<typeof createCampaignBodySchema>;

export const patchCampaignBodySchema = z.object(campaignFields).partial().strict();
export type PatchCampaignBody = z.infer<typeof patchCampaignBodySchema>;

/** `expectedTotalCents` (optional): the budget the client showed. The order is refused if the draft's budget is another one by now. */
export const submitCampaignBodySchema = z.object({ expectedTotalCents: z.number().int().min(0).optional() }).strict().default({});

export const reportQuerySchema = z.object({ format: z.enum(['json', 'csv']).default('json') });

export const topupBodySchema = z.object({
  amountCents: z.number().int().min(5000).max(500000),
  method: z.enum(['card', 'bank']),
}).strict();
export type TopupBody = z.infer<typeof topupBodySchema>;

export const memberInviteBodySchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  role: z.enum(MEMBER_ROLES),
}).strict();
export const acceptInviteBodySchema = z.object({ token: z.string().min(20).max(200).regex(/^[\w-]+$/) }).strict();

// ── staff ──
export const rejectBodySchema = z.object({ reason: requiredText(1000) }).strict();
export const inventoryQuerySchema = z.object({ placement: placementId.default('boards') });
/** `key` (optional): the caller's idempotency key. A second request with the same key for the same advertiser credits nothing. */
export const creditBodySchema = z.object({
  amountCents: z.number().int().min(1).max(10_000_00),
  note: requiredText(300),
  key: z.string().regex(/^[\w.:-]{8,80}$/).optional(),
}).strict();
export const createInviteBodySchema = z.object({
  company: requiredText(120),
  market: marketCode,
  creditCents: z.number().int().min(0).max(10_000_00),
  brand: creativeSpecSchema.partial().optional(),
}).strict();
export type CreateInviteBody = z.infer<typeof createInviteBodySchema>;
export const patchLeadBodySchema = z.object({ stage: z.enum(['new', 'proposal', 'won', 'lost']) }).strict();
export const createProposalBodySchema = z.object({
  leadId: uuid.nullable().optional(),
  advertiserId: uuid,
  title: requiredText(160),
  items: z.array(requiredText(200)).min(1).max(30),
  priceCents: z.number().int().min(0).max(100_000_00),
}).strict();
export type CreateProposalBody = z.infer<typeof createProposalBodySchema>;
export const topupsQuerySchema = z.object({ status: z.enum(['pending', 'paid', 'cancelled']).optional() });

export const putRateCardBodySchema = z.object({
  placements: z.array(z.object({
    id: placementId,
    rates: z.array(z.number().int().min(0).max(1_000_00)).length(3),
    enabled: z.boolean(),
  }).strict()).max(32).default([]),
  markets: z.array(z.object({ code: marketCode, tier: z.number().int().min(0).max(2), enabled: z.boolean() }).strict()).max(64).default([]),
  // `inventory` is derived from real traffic and cannot be set by hand.
  settings: z.object(settingSchemas).partial().strict().optional(),
}).strict();
export type PutRateCardBody = z.infer<typeof putRateCardBodySchema>;
