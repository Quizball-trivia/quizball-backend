/**
 * Campaigns: drafts, quotes, and the order lifecycle (submit → review → approve / reject, cancel, pause, resume, settle).
 *
 * A campaign is a budget spent at a price per 1,000 viewable impressions. Sending it holds the whole budget; closing it
 * (at the end of the flight, or on a cancel while it runs) charges what was delivered and gives the rest back.
 *
 * Money moves only inside one transaction that first locks the campaign row, then the advertiser row, and re-checks
 * everything under those locks, so a repeated request finds the campaign already moved on and nothing is paid or
 * returned twice. Sending also takes one advisory lock per placement × market (in a fixed order), so two orders sent
 * together each see what the other plans to deliver.
 */
import { AppError, ConflictError, ErrorCode, NotFoundError, ValidationError } from '../../core/errors.js';
import type { Json } from '../../db/types.js';
import { sql } from '../../db/index.js';
import { assertNotBlocked, assertVerified, requireCampaignMember, requireMember } from './ads.access.js';
import { adsEmails } from './ads.emails.js';
import { balanceOf, lockAdvertiser, lockAdvertiserForRelease, releaseHold, sweepExpiredCredit, writeLedger, type LockedAdvertiser } from './ads.money.js';
import { cellSpendCents, paceOf, quote, QuoteInputError, settleHold, splitPayment, type PlannedCell, type Quote, type QuoteInput } from './ads.pricing.js';
import { getRateCard, inTx, loadRateCard, refreshInventorySoon, type Db } from './ads.rate-card.js';
import type { CreateCampaignBody, PatchCampaignBody, QuoteBody } from './ads.schemas.js';
import { creativeImageUrl } from './ads.storage.js';
import { BOOKED_STATUSES, type CampaignCard, type CampaignStatus, type CreativeSpec, type LineInput, type RateCard } from './ads.types.js';
import { adsToday, daysBetween, endOfDay } from './ads.weeks.js';

// ── rows and wire shapes ───────────────────────────────────────────────────
interface CampaignRow {
  id: string;
  advertiser_id: string;
  name: string;
  goal: 'seen' | 'moment' | 'visit';
  status: CampaignStatus;
  creative_id: string | null;
  card: CampaignCard;
  markets: string[];
  starts_on: string | null;
  ends_on: string | null;
  /** The budget: what is held when the campaign is sent. */
  price_cents: number;
  credit_cents: number;
  cash_cents: number;
  spent_cents: number;
  estimate: unknown;
  review_note: string | null;
  reviewed_at: Date | null;
  submitted_at: Date | null;
  settled_at: Date | null;
  paused_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const campaignColumns = (db: Db) => db`
  c.id, c.advertiser_id, c.name, c.goal, c.status, c.creative_id, c.card, c.markets,
  c.starts_on::text AS starts_on, c.ends_on::text AS ends_on,
  c.price_cents, c.credit_cents, c.cash_cents, c.spent_cents, c.estimate, c.review_note,
  c.reviewed_at, c.submitted_at, c.settled_at, c.paused_at, c.created_at, c.updated_at`;

/** One cell of a sent campaign: a placement in a market, with the CPM locked when it was sent. */
interface CellRow {
  campaign_id: string;
  placement_id: string;
  market: string;
  cpm_cents: number;
  price_cents: number;
  planned_impressions: number;
  /** Viewable impressions counted so far. */
  impressions: number;
}

async function cellsOf(db: Db, campaignIds: string[]): Promise<CellRow[]> {
  if (campaignIds.length === 0) return [];
  return db<CellRow[]>`
    SELECT b.campaign_id, b.placement_id, b.market, b.cpm_cents, b.price_cents, b.planned_impressions,
           coalesce((SELECT sum(d.impressions) FROM ads.delivery d WHERE d.line_id = b.line_id AND d.market = b.market), 0)::float8 AS impressions
      FROM ads.bookings b JOIN ads.placements p ON p.id = b.placement_id
     WHERE b.campaign_id = ANY(${campaignIds}::uuid[]) ORDER BY p.sort, b.placement_id, b.market`;
}

const spendOf = (c: CellRow) => cellSpendCents(c.price_cents, c.cpm_cents, c.impressions);

export function cellView(c: CellRow) {
  return {
    placementId: c.placement_id, market: c.market, cpmCents: c.cpm_cents, budgetCents: c.price_cents,
    plannedImpressions: c.planned_impressions, impressions: c.impressions, spentCents: spendOf(c),
  };
}

/** What the cells of a sent campaign add up to. */
function cellTotals(cells: CellRow[]) {
  let planned = 0;
  let expectedSpend = 0;
  let impressions = 0;
  let spent = 0;
  for (const c of cells) {
    planned += c.planned_impressions;
    expectedSpend += Math.floor((c.planned_impressions * c.cpm_cents) / 1000);
    impressions += c.impressions;
    spent += spendOf(c);
  }
  return { planned, expectedSpend, impressions, spent, blendedCpm: planned > 0 ? Math.round((expectedSpend * 1000) / planned) : 0 };
}

const numberIn = (value: unknown, key: string): number => {
  const n = (value as Record<string, unknown> | null)?.[key];
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
};

/** `cells` are this campaign's cells: none while it is a draft, then the planned numbers come from its saved estimate. */
export function campaignView(c: CampaignRow, cells: CellRow[]) {
  const totals = cellTotals(cells);
  const sent = cells.length > 0;
  return {
    id: c.id,
    advertiserId: c.advertiser_id,
    name: c.name,
    goal: c.goal,
    status: c.status,
    creativeId: c.creative_id,
    card: c.card ?? {},
    markets: c.markets,
    startsOn: c.starts_on,
    endsOn: c.ends_on,
    budgetCents: c.price_cents,
    /** Settled: what was charged. Before that: delivered impressions at the locked CPMs, capped per cell, as of now. */
    spentCents: c.settled_at ? c.spent_cents : totals.spent,
    /** The parts of the budget held from credit and from cash. */
    creditCents: c.credit_cents,
    cashCents: c.cash_cents,
    /** Viewable impressions counted so far. */
    impressions: totals.impressions,
    plannedImpressions: sent ? totals.planned : numberIn(c.estimate, 'plannedImpressions'),
    blendedCpmCents: sent ? totals.blendedCpm : numberIn(c.estimate, 'blendedCpmCents'),
    estimate: c.estimate ?? null,
    reviewNote: c.review_note,
    reviewedAt: c.reviewed_at,
    submittedAt: c.submitted_at,
    settledAt: c.settled_at,
    pausedAt: c.paused_at,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  };
}
export type CampaignView = ReturnType<typeof campaignView>;

export interface CreativeRow {
  id: string;
  advertiser_id: string;
  name: string;
  spec: CreativeSpec;
  image_path: string | null;
  status: 'draft' | 'review' | 'approved' | 'rejected';
  review_note: string | null;
  created_at: Date;
}

export function creativeView(c: CreativeRow) {
  return {
    id: c.id,
    advertiserId: c.advertiser_id,
    name: c.name,
    spec: c.spec ?? {},
    imageUrl: creativeImageUrl(c.image_path),
    status: c.status,
    reviewNote: c.review_note,
    createdAt: c.created_at,
  };
}

interface LineRow { id: string; campaign_id: string; placement_id: string }
const lineView = (l: LineRow) => ({ id: l.id, placementId: l.placement_id });

async function linesOf(db: Db, campaignIds: string[]): Promise<LineRow[]> {
  if (campaignIds.length === 0) return [];
  return db<LineRow[]>`
    SELECT l.id, l.campaign_id, l.placement_id
      FROM ads.campaign_lines l JOIN ads.placements p ON p.id = l.placement_id
     WHERE l.campaign_id = ANY(${campaignIds}::uuid[]) ORDER BY p.sort, l.placement_id`;
}

async function creativeOf(db: Db, creativeId: string | null): Promise<CreativeRow | null> {
  if (!creativeId) return null;
  const [row] = await db<CreativeRow[]>`
    SELECT id, advertiser_id, name, spec, image_path, status, review_note, created_at FROM ads.creatives WHERE id = ${creativeId}`;
  return row ?? null;
}

// ── quotes ─────────────────────────────────────────────────────────────────
/**
 * Cells of campaigns that hold a budget and overlap a date range: what is already planned against the forecast.
 * `placementIds` and `markets` narrow it down; `exceptCampaignId` leaves a campaign's own cells out.
 */
export async function plannedCells(
  db: Db,
  range: { from: string; to: string; placementIds?: string[]; markets?: string[]; exceptCampaignId?: string },
): Promise<PlannedCell[]> {
  const rows = await db<Array<{ placement_id: string; market: string; planned: number; starts_on: string; ends_on: string }>>`
    SELECT b.placement_id, b.market, b.planned_impressions AS planned, c.starts_on::text AS starts_on, c.ends_on::text AS ends_on
      FROM ads.bookings b JOIN ads.campaigns c ON c.id = b.campaign_id
     WHERE c.status = ANY(${[...BOOKED_STATUSES]}::text[]) AND b.planned_impressions > 0
       AND c.starts_on <= ${range.to}::date AND c.ends_on >= ${range.from}::date
       ${range.placementIds ? db`AND b.placement_id = ANY(${range.placementIds}::text[])` : db``}
       ${range.markets ? db`AND b.market = ANY(${range.markets}::text[])` : db``}
       ${range.exceptCampaignId ? db`AND c.id <> ${range.exceptCampaignId}` : db``}`;
  return rows.map((r) => ({ placementId: r.placement_id, market: r.market, plannedImpressions: r.planned, startsOn: r.starts_on, endsOn: r.ends_on }));
}

/** The quote for a set of fields as of today, against what other campaigns already plan. Unknown placements or markets: 422. */
async function quoteFor(db: Db, card: RateCard, input: QuoteInput, today: string, exceptCampaignId?: string): Promise<Quote> {
  const { startsOn, endsOn } = input;
  const flight = startsOn && endsOn && startsOn <= endsOn;
  const others = flight && input.lines.length > 0 && input.markets.length > 0
    ? await plannedCells(db, { from: startsOn, to: endsOn, placementIds: input.lines.map((l) => l.placementId), markets: input.markets, exceptCampaignId })
    : [];
  try {
    return quote(card, input, today, others);
  } catch (error) {
    if (error instanceof QuoteInputError) throw new ValidationError(error.message);
    throw error;
  }
}

/** What a campaign is saved with: the numbers its builder showed. They are worked out again, under locks, when it is sent. */
function estimateJson(q: Quote): Json {
  return {
    impressions: q.impressions, people: q.people, plannedImpressions: q.impressions.high, expectedSpendCents: q.expectedSpendCents,
    blendedCpmCents: q.blendedCpmCents, limited: q.limited, maxUsefulBudgetCents: q.maxUsefulBudgetCents, days: q.days,
  } as unknown as Json;
}

// ── the campaigns service ──────────────────────────────────────────────────
async function assertCreativeOwned(db: Db, advertiserId: string, creativeId: string | null): Promise<void> {
  if (!creativeId) return;
  const [row] = await db`SELECT 1 FROM ads.creatives WHERE id = ${creativeId} AND advertiser_id = ${advertiserId}`;
  if (!row) throw new ValidationError('That creative does not belong to this company');
}

async function replaceLines(tx: Db, campaignId: string, lines: LineInput[]): Promise<void> {
  await tx`DELETE FROM ads.campaign_lines WHERE campaign_id = ${campaignId}`;
  for (const line of lines) {
    await tx`INSERT INTO ads.campaign_lines (campaign_id, placement_id) VALUES (${campaignId}, ${line.placementId})`;
  }
}

async function lockCampaign(tx: Db, campaignId: string): Promise<CampaignRow> {
  const [row] = await tx<CampaignRow[]>`SELECT ${campaignColumns(tx)} FROM ads.campaigns c WHERE c.id = ${campaignId} FOR UPDATE`;
  if (!row) throw new NotFoundError('Campaign not found');
  return row;
}

async function detail(db: Db, campaign: CampaignRow) {
  const lines = await linesOf(db, [campaign.id]);
  const creative = await creativeOf(db, campaign.creative_id);
  const cells = await cellsOf(db, [campaign.id]);
  return {
    campaign: campaignView(campaign, cells), lines: lines.map(lineView), creative: creative ? creativeView(creative) : null,
    estimate: campaign.estimate ?? null, cells: cells.map(cellView),
  };
}

/**
 * Close a campaign that was approved: charge what its cells delivered (each at its locked CPM, never more than its
 * budget), credit first, and give the rest of the hold back in one `release` row. The caller holds the campaign and
 * advertiser row locks and has checked that the campaign is still open, so this runs once per campaign.
 */
export async function settleInTx(
  tx: Db,
  campaign: { id: string; name: string; credit_cents: number; cash_cents: number },
  advertiser: LockedAdvertiser,
  status: 'done' | 'cancelled',
  now: Date,
  by: string | null,
): Promise<{ spentCents: number; returnedCents: number }> {
  const spend = (await cellsOf(tx, [campaign.id])).reduce((sum, cell) => sum + spendOf(cell), 0);
  const closed = settleHold({ creditCents: campaign.credit_cents, cashCents: campaign.cash_cents }, spend);
  await releaseHold(tx, advertiser, {
    campaignId: campaign.id, cashCents: closed.cashBackCents, creditCents: closed.creditBackCents,
    note: `Unspent budget returned: ${campaign.name}`, createdBy: by,
  }, adsToday(now));
  await tx`
    UPDATE ads.campaigns SET status = ${status}, spent_cents = ${closed.spentCents}, settled_at = ${now}, paused_at = NULL, updated_at = now()
     WHERE id = ${campaign.id}`;
  return { spentCents: closed.spentCents, returnedCents: closed.cashBackCents + closed.creditBackCents };
}

const MAX_OPEN_DRAFTS = 200;
/** A report lists at most this many days and this many keys per breakdown. */
const REPORT_DAYS = 120;
const REPORT_KEYS = 25;

export const adsCampaigns = {
  async quote(userId: string, advertiserId: string, body: QuoteBody, now: Date = new Date()) {
    await requireMember(sql, userId, advertiserId);
    refreshInventorySoon();
    return quoteFor(sql, await getRateCard(), body, adsToday(now));
  },

  async list(userId: string, advertiserId: string) {
    await requireMember(sql, userId, advertiserId);
    const rows = await sql<CampaignRow[]>`
      SELECT ${campaignColumns(sql)} FROM ads.campaigns c WHERE c.advertiser_id = ${advertiserId}
       ORDER BY c.created_at DESC LIMIT 500`;
    const ids = rows.map((r) => r.id);
    const lines = await linesOf(sql, ids);
    const cells = await cellsOf(sql, ids);
    return {
      campaigns: rows.map((r) => ({
        ...campaignView(r, cells.filter((c) => c.campaign_id === r.id)),
        lines: lines.filter((l) => l.campaign_id === r.id).map(lineView),
      })),
    };
  },

  async get(userId: string, campaignId: string) {
    await requireCampaignMember(sql, userId, campaignId);
    const [row] = await sql<CampaignRow[]>`SELECT ${campaignColumns(sql)} FROM ads.campaigns c WHERE c.id = ${campaignId}`;
    if (!row) throw new NotFoundError('Campaign not found');
    return detail(sql, row);
  },

  async create(userId: string, advertiserId: string, body: CreateCampaignBody, now: Date = new Date()) {
    const { advertiser } = await requireMember(sql, userId, advertiserId, 'campaigns');
    assertNotBlocked(advertiser);
    const card = await getRateCard();
    const markets = [...new Set(body.markets)];
    const q = await quoteFor(sql, card, { lines: body.lines, markets, startsOn: body.startsOn, endsOn: body.endsOn, budgetCents: body.budgetCents }, adsToday(now));
    return inTx(async (tx) => {
      await assertCreativeOwned(tx, advertiserId, body.creativeId);
      const [{ n }] = await tx<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM ads.campaigns WHERE advertiser_id = ${advertiserId} AND status = 'draft'`;
      if (n >= MAX_OPEN_DRAFTS) throw new ConflictError('Too many open drafts. Finish or cancel some first.');
      const [row] = await tx<CampaignRow[]>`
        INSERT INTO ads.campaigns AS c (advertiser_id, name, goal, creative_id, card, markets, starts_on, ends_on,
                                        price_cents, estimate, created_by)
        VALUES (${advertiserId}, ${body.name}, ${body.goal}, ${body.creativeId}, ${tx.json(body.card as unknown as Json)},
                ${markets}::text[], ${body.startsOn}::date, ${body.endsOn}::date,
                ${q.budgetCents}, ${tx.json(estimateJson(q))}, ${userId})
        RETURNING ${campaignColumns(tx)}`;
      await replaceLines(tx, row.id, body.lines);
      return detail(tx, row);
    });
  },

  /** Edit a draft. A rejected campaign ("changes needed") becomes a draft again when it is edited. */
  async patch(userId: string, campaignId: string, body: PatchCampaignBody, now: Date = new Date()) {
    const { advertiser } = await requireCampaignMember(sql, userId, campaignId, 'campaigns');
    assertNotBlocked(advertiser);
    const card = await getRateCard();
    return inTx(async (tx) => {
      const current = await lockCampaign(tx, campaignId);
      if (current.status !== 'draft' && current.status !== 'rejected') {
        throw new ConflictError('Only a draft can be edited');
      }
      if (body.creativeId !== undefined) await assertCreativeOwned(tx, current.advertiser_id, body.creativeId);
      const lines = body.lines ?? (await linesOf(tx, [campaignId])).map((l) => ({ placementId: l.placement_id }));
      const markets = body.markets ? [...new Set(body.markets)] : current.markets;
      const startsOn = body.startsOn !== undefined ? body.startsOn : current.starts_on;
      const endsOn = body.endsOn !== undefined ? body.endsOn : current.ends_on;
      const q = await quoteFor(tx, card, { lines, markets, startsOn, endsOn, budgetCents: body.budgetCents ?? current.price_cents }, adsToday(now), campaignId);
      const [row] = await tx<CampaignRow[]>`
        UPDATE ads.campaigns AS c SET
          name = ${body.name ?? current.name},
          goal = ${body.goal ?? current.goal},
          creative_id = ${body.creativeId !== undefined ? body.creativeId : current.creative_id},
          card = ${tx.json((body.card ?? current.card ?? {}) as unknown as Json)},
          markets = ${markets}::text[], starts_on = ${startsOn}::date, ends_on = ${endsOn}::date,
          price_cents = ${q.budgetCents}, credit_cents = 0, cash_cents = 0, spent_cents = 0, settled_at = NULL,
          estimate = ${tx.json(estimateJson(q))},
          status = 'draft', updated_at = now()
        WHERE c.id = ${campaignId}
        RETURNING ${campaignColumns(tx)}`;
      if (body.lines) await replaceLines(tx, campaignId, body.lines);
      return detail(tx, row);
    });
  },

  /**
   * Send a draft for review: hold the whole budget (credit first, then cash) and write its cells, each with the CPM of
   * this moment (a later change of the rate card never touches a campaign that was sent), or change nothing.
   * 422 with a quote problem code (details.problems) · 409 INSUFFICIENT_FUNDS {shortCents} · 409 PRICE_CHANGED {totalCents}.
   */
  async submit(userId: string, campaignId: string, expectedTotalCents?: number, now: Date = new Date()) {
    await requireCampaignMember(sql, userId, campaignId, 'campaigns');
    const today = adsToday(now);
    const result = await inTx(async (tx) => {
      const campaign = await lockCampaign(tx, campaignId);
      if (campaign.status !== 'draft') throw new ConflictError('This campaign was already sent');
      const advertiser = await lockAdvertiser(tx, campaign.advertiser_id);
      assertVerified(advertiser);

      const card = await loadRateCard(tx);
      const lines = await linesOf(tx, [campaignId]);
      if (lines.length === 0) throw new ValidationError('Choose at least one placement');
      if (campaign.markets.length === 0) throw new ValidationError('Choose at least one country');
      const creative = await creativeOf(tx, campaign.creative_id);
      if (!creative || creative.advertiser_id !== campaign.advertiser_id) throw new ValidationError('Add a creative before sending the campaign');
      if (lines.some((l) => l.placement_id === 'result' || l.placement_id === 'home') && !campaign.card?.headline?.trim()) {
        throw new ValidationError('Write a headline for the card');
      }
      if (expectedTotalCents !== undefined && expectedTotalCents !== campaign.price_cents) {
        throw new AppError('The budget of this campaign has changed since you last saw it', 409, ErrorCode.ADS_PRICE_CHANGED, { totalCents: campaign.price_cents });
      }

      // One lock per placement × market, always in the same order, held to the end of the transaction: two orders
      // sent together each count the other's planned impressions.
      const keys = lines.flatMap((l) => campaign.markets.map((m) => `ads:cell:${l.placement_id}:${m}`));
      await tx`
        SELECT pg_advisory_xact_lock(k.h)
          FROM (SELECT DISTINCT hashtextextended(key, 0) AS h FROM unnest(${keys}::text[]) AS key ORDER BY 1 OFFSET 0) k`;
      const q = await quoteFor(tx, card, {
        lines: lines.map((l) => ({ placementId: l.placement_id })), markets: campaign.markets,
        startsOn: campaign.starts_on, endsOn: campaign.ends_on, budgetCents: campaign.price_cents,
      }, today, campaignId);
      if (q.problems.length > 0) {
        throw new AppError(q.problems[0].message, 422, q.problems[0].code, { problems: q.problems });
      }

      // Credit past its end date is taken back first: it cannot pay for an order.
      await sweepExpiredCredit(tx, advertiser.id, today);
      const pay = splitPayment(q.budgetCents, await balanceOf(tx, advertiser.id));
      if (pay.shortCents > 0) {
        throw new AppError('Your balance does not cover this budget', 409, ErrorCode.ADS_INSUFFICIENT_FUNDS, { shortCents: pay.shortCents });
      }

      await tx`DELETE FROM ads.bookings WHERE campaign_id = ${campaignId}`;
      const lineIdOf = new Map(lines.map((l) => [l.placement_id, l.id]));
      const cells = q.rows.map((r) => ({
        campaign_id: campaignId, line_id: lineIdOf.get(r.placementId)!, placement_id: r.placementId, market: r.market,
        units: 1, price_cents: r.budgetCents, cpm_cents: r.cpmCents, planned_impressions: r.plannedImpressions,
      }));
      await tx`INSERT INTO ads.bookings ${tx(cells, 'campaign_id', 'line_id', 'placement_id', 'market', 'units', 'price_cents', 'cpm_cents', 'planned_impressions')}`;
      await writeLedger(tx, {
        advertiserId: advertiser.id, kind: 'hold', cashCents: -pay.cashCents, creditCents: -pay.creditCents,
        campaignId, note: `Budget held: ${campaign.name}`, createdBy: userId,
      });
      const [row] = await tx<CampaignRow[]>`
        UPDATE ads.campaigns AS c SET
          status = 'review', price_cents = ${q.budgetCents}, credit_cents = ${pay.creditCents}, cash_cents = ${pay.cashCents},
          spent_cents = 0, estimate = ${tx.json(estimateJson(q))},
          submitted_at = ${now}, review_note = NULL, reviewed_at = NULL, reviewed_by = NULL, settled_at = NULL,
          brand = NULL, paused_at = NULL, updated_at = now()
        WHERE c.id = ${campaignId}
        RETURNING ${campaignColumns(tx)}`;
      await tx`UPDATE ads.creatives SET status = 'review', review_note = NULL WHERE id = ${creative.id} AND status IN ('draft', 'rejected')`;
      return { view: await detail(tx, row), advertiserName: advertiser.name, row };
    });
    adsEmails.staffNewOrder({
      id: campaignId, name: result.row.name, advertiserName: result.advertiserName,
      budgetCents: result.row.price_cents, submittedAt: result.row.submitted_at ?? now,
    });
    return result.view;
  },

  /**
   * Cancel. Before it has run (still in review, or approved with its first day ahead) the whole hold comes back exactly
   * as it was taken. Once it has started (running or paused) it is closed at once: what was delivered is charged and
   * the unspent budget comes back.
   */
  async cancel(userId: string, campaignId: string, now: Date = new Date()) {
    await requireCampaignMember(sql, userId, campaignId, 'campaigns');
    const today = adsToday(now);
    return inTx(async (tx) => {
      const campaign = await lockCampaign(tx, campaignId);
      if (campaign.status === 'cancelled') return detail(tx, campaign);
      if (campaign.status === 'draft' || campaign.status === 'rejected') {
        const [row] = await tx<CampaignRow[]>`
          UPDATE ads.campaigns AS c SET status = 'cancelled', updated_at = now() WHERE c.id = ${campaignId} RETURNING ${campaignColumns(tx)}`;
        return detail(tx, row);
      }
      if (campaign.status === 'done') throw new ConflictError('A finished campaign cannot be cancelled');
      const advertiser = await lockAdvertiserForRelease(tx, campaign.advertiser_id);
      const started = campaign.status !== 'review' && campaign.starts_on !== null && campaign.starts_on <= today;
      if (started) {
        await settleInTx(tx, campaign, advertiser, 'cancelled', now, userId);
        return detail(tx, await lockCampaign(tx, campaignId));
      }
      await releaseHold(tx, advertiser, {
        campaignId, cashCents: campaign.cash_cents, creditCents: campaign.credit_cents,
        note: `Cancelled: ${campaign.name}`, createdBy: userId,
      }, today);
      await tx`DELETE FROM ads.bookings WHERE campaign_id = ${campaignId}`;
      const [row] = await tx<CampaignRow[]>`
        UPDATE ads.campaigns AS c SET status = 'cancelled', paused_at = NULL, updated_at = now() WHERE c.id = ${campaignId} RETURNING ${campaignColumns(tx)}`;
      return detail(tx, row);
    });
  },

  /** Pause: nothing is shown while it is paused. The last day does not move and nothing happens to the money. */
  async pause(userId: string, campaignId: string, now: Date = new Date()) {
    const { advertiser } = await requireCampaignMember(sql, userId, campaignId, 'campaigns');
    assertNotBlocked(advertiser);
    return inTx(async (tx) => {
      const campaign = await lockCampaign(tx, campaignId);
      if (campaign.status === 'paused') return detail(tx, campaign);
      if (campaign.status !== 'scheduled' && campaign.status !== 'running') throw new ConflictError('Only a scheduled or running campaign can be paused');
      const [row] = await tx<CampaignRow[]>`
        UPDATE ads.campaigns AS c SET status = 'paused', paused_at = ${now}, updated_at = now() WHERE c.id = ${campaignId} RETURNING ${campaignColumns(tx)}`;
      return detail(tx, row);
    });
  },

  async resume(userId: string, campaignId: string, now: Date = new Date()) {
    const { advertiser } = await requireCampaignMember(sql, userId, campaignId, 'campaigns');
    assertNotBlocked(advertiser);
    const today = adsToday(now);
    return inTx(async (tx) => {
      const campaign = await lockCampaign(tx, campaignId);
      if (campaign.status === 'scheduled' || campaign.status === 'running') return detail(tx, campaign);
      if (campaign.status !== 'paused') throw new ConflictError('Only a paused campaign can be resumed');
      const next: CampaignStatus = campaign.starts_on && campaign.starts_on <= today ? 'running' : 'scheduled';
      const [row] = await tx<CampaignRow[]>`
        UPDATE ads.campaigns AS c SET status = ${next}, paused_at = NULL, updated_at = now()
         WHERE c.id = ${campaignId} RETURNING ${campaignColumns(tx)}`;
      return detail(tx, row);
    });
  },

  async report(userId: string, campaignId: string, now: Date = new Date()) {
    await requireCampaignMember(sql, userId, campaignId);
    const [campaign] = await sql<CampaignRow[]>`SELECT ${campaignColumns(sql)} FROM ads.campaigns c WHERE c.id = ${campaignId}`;
    if (!campaign) throw new NotFoundError('Campaign not found');
    // A day's spend is its impressions at each cell's CPM, before the cell budgets cap it.
    const daily = await sql<Array<{ day: string; impressions: number; shows: number; seconds: number; clicks: number; codes: number; spend: number }>>`
      SELECT d.day::text AS day, sum(d.impressions)::float8 AS impressions, sum(d.shows)::float8 AS shows,
             sum(d.seconds_in_view)::float8 AS seconds, sum(d.clicks)::float8 AS clicks, sum(d.code_copies)::float8 AS codes,
             coalesce(sum(d.impressions::numeric * b.cpm_cents) / 1000, 0)::float8 AS spend
        FROM ads.delivery d LEFT JOIN ads.bookings b ON b.line_id = d.line_id AND b.market = d.market
       WHERE d.campaign_id = ${campaignId} GROUP BY d.day ORDER BY d.day DESC LIMIT ${REPORT_DAYS}`;
    daily.reverse();
    // Over the whole flight: `daily` stops at REPORT_DAYS.
    const [totals] = await sql<Array<{ impressions: number; shows: number; seconds: number; clicks: number; codes: number }>>`
      SELECT coalesce(sum(impressions), 0)::float8 AS impressions, coalesce(sum(shows), 0)::float8 AS shows,
             coalesce(sum(seconds_in_view), 0)::float8 AS seconds, coalesce(sum(clicks), 0)::float8 AS clicks, coalesce(sum(code_copies), 0)::float8 AS codes
        FROM ads.delivery WHERE campaign_id = ${campaignId}`;
    const by = async (column: 'game' | 'device') => {
      const rows = await sql<Array<{ key: string; impressions: number }>>`
        SELECT ${sql(column)} AS key, sum(impressions)::float8 AS impressions
          FROM ads.delivery WHERE campaign_id = ${campaignId} GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${REPORT_KEYS}`;
      return rows.map((r) => ({ key: r.key, impressions: r.impressions }));
    };
    const cells = await cellsOf(sql, [campaignId]);
    /** A breakdown by one side of the cells. `cpmCents` is the locked CPM, averaged by cell budget when a row has several cells. */
    const byCell = (pick: (c: CellRow) => string) => {
      const groups = new Map<string, { impressions: number; spentCents: number; budget: number; weighted: number; cpm: number; n: number }>();
      for (const c of cells) {
        const g = groups.get(pick(c)) ?? { impressions: 0, spentCents: 0, budget: 0, weighted: 0, cpm: 0, n: 0 };
        g.impressions += c.impressions;
        g.spentCents += spendOf(c);
        g.budget += c.price_cents;
        g.weighted += c.price_cents * c.cpm_cents;
        g.cpm += c.cpm_cents;
        g.n += 1;
        groups.set(pick(c), g);
      }
      return [...groups.entries()]
        .map(([key, g]) => ({ key, impressions: g.impressions, spentCents: g.spentCents, cpmCents: Math.round(g.budget > 0 ? g.weighted / g.budget : g.cpm / g.n) }))
        .sort((a, b) => b.impressions - a.impressions || a.key.localeCompare(b.key))
        .slice(0, REPORT_KEYS);
    };
    const [{ people }] = await sql<Array<{ people: number }>>`SELECT count(*)::int AS people FROM ads.viewers WHERE campaign_id = ${campaignId}`;
    const today = adsToday(now);
    const view = campaignView(campaign, cells);
    const daysTotal = campaign.starts_on && campaign.ends_on ? daysBetween(campaign.starts_on, campaign.ends_on) + 1 : 0;
    const approved = ['running', 'paused', 'done'].includes(campaign.status) || (campaign.status === 'cancelled' && campaign.settled_at !== null);
    const started = approved && campaign.starts_on !== null && campaign.starts_on <= today;
    const daysElapsed = started ? Math.min(daysTotal, daysBetween(campaign.starts_on!, today) + 1) : 0;
    const flightStart = campaign.starts_on ? Date.parse(`${campaign.starts_on}T00:00:00Z`) : 0;
    const flightMs = campaign.starts_on && campaign.ends_on ? endOfDay(campaign.ends_on) - flightStart : 0;
    const { impressions } = totals;
    return {
      totals: {
        people,
        impressions,
        shows: totals.shows,
        secondsInView: totals.seconds,
        clicks: totals.clicks,
        codeCopies: totals.codes,
      },
      budgetCents: view.budgetCents,
      spentCents: view.spentCents,
      remainingCents: Math.max(0, view.budgetCents - view.spentCents),
      effectiveCpmCents: impressions > 0 ? Math.round((view.spentCents * 1000) / impressions) : 0,
      plannedImpressions: view.plannedImpressions,
      pace: paceOf({
        plannedImpressions: view.plannedImpressions, delivered: impressions,
        elapsedShare: flightMs > 0 ? (now.getTime() - flightStart) / flightMs : 0,
        started, finished: campaign.status === 'done' || (campaign.status === 'cancelled' && campaign.settled_at !== null),
      }),
      daysElapsed,
      daysTotal,
      daily: daily.map((r) => ({ day: r.day, impressions: r.impressions, shows: r.shows, secondsInView: r.seconds, clicks: r.clicks, spendCents: Math.round(r.spend) })),
      byGame: await by('game'),
      byDevice: await by('device'),
      byMarket: byCell((c) => c.market),
      byPlacement: byCell((c) => c.placement_id),
    };
  },

  // ── staff ──
  /** Campaigns waiting for review, oldest first, with everything a reviewer needs. */
  async queue() {
    const rows = await sql<Array<CampaignRow & { advertiser_name: string; advertiser_status: string }>>`
      SELECT ${campaignColumns(sql)}, a.name AS advertiser_name, a.status AS advertiser_status
        FROM ads.campaigns c JOIN ads.advertisers a ON a.id = c.advertiser_id
       WHERE c.status = 'review' ORDER BY c.submitted_at NULLS LAST, c.created_at LIMIT 200`;
    const ids = rows.map((r) => r.id);
    const lines = await linesOf(sql, ids);
    const cells = await cellsOf(sql, ids);
    const creativeIds = [...new Set(rows.map((r) => r.creative_id).filter((id): id is string => !!id))];
    const creatives = creativeIds.length === 0 ? [] : await sql<CreativeRow[]>`
      SELECT id, advertiser_id, name, spec, image_path, status, review_note, created_at FROM ads.creatives WHERE id = ANY(${creativeIds}::uuid[])`;
    return {
      campaigns: rows.map((r) => {
        const creative = creatives.find((c) => c.id === r.creative_id);
        const own = cells.filter((c) => c.campaign_id === r.id);
        const view = campaignView(r, own);
        return {
          campaign: view,
          advertiser: { id: r.advertiser_id, name: r.advertiser_name, status: r.advertiser_status },
          lines: lines.filter((l) => l.campaign_id === r.id).map(lineView),
          creative: creative ? creativeView(creative) : null,
          budgetCents: view.budgetCents,
          startsOn: view.startsOn,
          endsOn: view.endsOn,
          plannedImpressions: view.plannedImpressions,
          blendedCpmCents: view.blendedCpmCents,
          /** Less than 90% of the budget is expected to be spent: most of the rest will go back. */
          limited: cellTotals(own).expectedSpend < 0.9 * r.price_cents,
          cells: own.map(cellView),
        };
      }),
    };
  },

  /**
   * review → scheduled (or running when its first day has come). The hold stays; the creative is approved, and the
   * brand name shown with it is fixed as it is now: renaming the company later does not change what is on screen.
   */
  async approve(staffId: string, campaignId: string, now: Date = new Date()) {
    const today = adsToday(now);
    const result = await inTx(async (tx) => {
      const campaign = await lockCampaign(tx, campaignId);
      // A second click or a retry finds it already approved.
      if (campaign.status === 'scheduled' || campaign.status === 'running') return { row: campaign, changed: false };
      if (campaign.status !== 'review') throw new ConflictError('Only a campaign in review can be approved');
      const [advertiser] = await tx<Array<{ status: string; name: string }>>`SELECT status, name FROM ads.advertisers WHERE id = ${campaign.advertiser_id}`;
      // A blocked company's order never goes into the game: reject it (the money goes back), or unblock the company first.
      if (advertiser?.status === 'blocked') throw new ConflictError('This advertiser is blocked. Unblock it before approving its campaign, or send the campaign back.');
      if (advertiser?.status !== 'active') throw new ConflictError('Verify the advertiser before approving its campaign');
      const next: CampaignStatus = campaign.starts_on && campaign.starts_on <= today ? 'running' : 'scheduled';
      const [row] = await tx<CampaignRow[]>`
        UPDATE ads.campaigns AS c SET status = ${next}, reviewed_by = ${staffId}, reviewed_at = ${now}, review_note = NULL,
               brand = ${advertiser.name}, updated_at = now()
         WHERE c.id = ${campaignId} RETURNING ${campaignColumns(tx)}`;
      if (campaign.creative_id) await tx`UPDATE ads.creatives SET status = 'approved', review_note = NULL WHERE id = ${campaign.creative_id}`;
      return { row, changed: true };
    });
    if (result.changed) {
      adsEmails.campaignApproved({
        id: campaignId, advertiserId: result.row.advertiser_id, name: result.row.name,
        startsOn: result.row.starts_on, endsOn: result.row.ends_on,
      });
    }
    return detail(sql, result.row);
  },

  /**
   * Turn an order down: one `release` row gives back exactly the held cash and credit, and its cells are dropped.
   * Works for a campaign in review, and for a scheduled one that has not started (staff changing their mind).
   */
  async reject(staffId: string, campaignId: string, reason: string, now: Date = new Date()) {
    const today = adsToday(now);
    const result = await inTx(async (tx) => {
      const campaign = await lockCampaign(tx, campaignId);
      if (campaign.status === 'rejected') return { row: campaign, changed: false };
      const notStarted = campaign.status === 'scheduled' && campaign.starts_on !== null && campaign.starts_on > today;
      if (campaign.status !== 'review' && !notStarted) throw new ConflictError('Only a campaign that has not started can be rejected');
      const advertiser = await lockAdvertiserForRelease(tx, campaign.advertiser_id);
      await releaseHold(tx, advertiser, {
        campaignId, cashCents: campaign.cash_cents, creditCents: campaign.credit_cents,
        note: `Not approved: ${campaign.name}`, createdBy: staffId,
      }, today);
      await tx`DELETE FROM ads.bookings WHERE campaign_id = ${campaignId}`;
      const [row] = await tx<CampaignRow[]>`
        UPDATE ads.campaigns AS c SET status = 'rejected', review_note = ${reason}, reviewed_by = ${staffId}, reviewed_at = ${now}, updated_at = now()
         WHERE c.id = ${campaignId} RETURNING ${campaignColumns(tx)}`;
      if (campaign.creative_id) {
        await tx`UPDATE ads.creatives SET status = 'rejected', review_note = ${reason} WHERE id = ${campaign.creative_id} AND status = 'review'`;
      }
      return { row, changed: true };
    });
    if (result.changed) {
      adsEmails.campaignRejected({ id: campaignId, advertiserId: result.row.advertiser_id, name: result.row.name, reason, reviewedAt: result.row.reviewed_at ?? now });
    }
    return detail(sql, result.row);
  },
};

/**
 * An order nobody reviewed before its first day: it cannot run as planned, so it is cancelled and the held money goes
 * back, instead of sitting locked until someone notices. Returns false when it was reviewed or cancelled meanwhile.
 */
export async function releaseUnreviewed(campaignId: string, now: Date = new Date()): Promise<boolean> {
  const today = adsToday(now);
  const released = await inTx(async (tx) => {
    const campaign = await lockCampaign(tx, campaignId);
    if (campaign.status !== 'review' || !campaign.starts_on || campaign.starts_on > today) return null;
    const advertiser = await lockAdvertiserForRelease(tx, campaign.advertiser_id);
    await releaseHold(tx, advertiser, {
      campaignId, cashCents: campaign.cash_cents, creditCents: campaign.credit_cents,
      note: `Not reviewed in time: ${campaign.name}`, createdBy: null,
    }, today);
    await tx`DELETE FROM ads.bookings WHERE campaign_id = ${campaignId}`;
    await tx`
      UPDATE ads.campaigns SET status = 'cancelled', review_note = 'Not reviewed in time', updated_at = now() WHERE id = ${campaignId}`;
    return { campaign, advertiserName: advertiser.name };
  });
  if (!released) return false;
  adsEmails.campaignNotReviewed({
    id: campaignId, advertiserId: released.campaign.advertiser_id, name: released.campaign.name,
    advertiserName: released.advertiserName, budgetCents: released.campaign.price_cents,
  });
  return true;
}

const usd = (cents: number) => (cents / 100).toFixed(2);

/**
 * CSV of a report: one row per day, then a total row. A day's `spend_usd` is its impressions at the cell CPMs before
 * the budget caps them; the total row is what was really spent.
 */
export function reportCsv(report: {
  totals: { impressions: number; shows: number; secondsInView: number; clicks: number };
  spentCents: number;
  daily: Array<{ day: string; impressions: number; shows: number; secondsInView: number; clicks: number; spendCents: number }>;
}): string {
  const lines = ['day,viewable_impressions,shows,seconds_in_view,clicks,spend_usd'];
  for (const r of report.daily) lines.push([r.day, r.impressions, r.shows, r.secondsInView, r.clicks, usd(r.spendCents)].join(','));
  const t = report.totals;
  lines.push(['total', t.impressions, t.shows, t.secondsInView, t.clicks, usd(report.spentCents)].join(','));
  return `${lines.join('\n')}\n`;
}
