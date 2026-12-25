/**
 * Campaigns: drafts, quotes, and the order lifecycle (submit → review → approve / reject, cancel, pause, resume).
 *
 * Money and inventory move only inside one transaction that first locks the campaign row, then the advertiser row,
 * then one advisory lock per placement × market × week (taken in a fixed order), and re-checks everything under those
 * locks. Two orders can therefore never overbook a week, and a repeated request finds the campaign already moved on.
 */
import { AppError, ConflictError, ErrorCode, NotFoundError, ValidationError } from '../../core/errors.js';
import type { Json } from '../../db/types.js';
import { sql } from '../../db/index.js';
import { assertNotBlocked, assertVerified, requireCampaignMember, requireMember } from './ads.access.js';
import { adsEmails } from './ads.emails.js';
import { balanceOf, lockAdvertiser, releaseHold, sweepExpiredCredit, writeLedger } from './ads.money.js';
import { bookingRows, quote, QuoteInputError, splitPayment, type Quote } from './ads.pricing.js';
import { getRateCard, inTx, loadRateCard, refreshInventorySoon, type Db } from './ads.rate-card.js';
import type { CreateCampaignBody, PatchCampaignBody, QuoteBody } from './ads.schemas.js';
import { creativeImageUrl } from './ads.storage.js';
import { BOOKED_STATUSES, type CampaignCard, type CampaignStatus, type CreativeSpec, type LineInput, type RateCard } from './ads.types.js';
import { activeShare, addDays, adsToday, availability, daysBetween, secondsInsideWeeks, slotKey, upcomingWeeks, weekOpen, type Need, type WeekAvailability } from './ads.weeks.js';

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
  weeks: string[];
  starts_on: string | null;
  ends_on: string | null;
  price_cents: number;
  credit_cents: number;
  cash_cents: number;
  promise_impressions: number;
  estimate: unknown;
  review_note: string | null;
  reviewed_at: Date | null;
  submitted_at: Date | null;
  settled_at: Date | null;
  paused_at: Date | null;
  paused_seconds: number;
  created_at: Date;
  updated_at: Date;
}

const campaignColumns = (db: Db) => db`
  c.id, c.advertiser_id, c.name, c.goal, c.status, c.creative_id, c.card, c.markets,
  c.weeks::text[] AS weeks, c.starts_on::text AS starts_on, c.ends_on::text AS ends_on,
  c.price_cents, c.credit_cents, c.cash_cents, c.promise_impressions, c.estimate, c.review_note,
  c.reviewed_at, c.submitted_at, c.settled_at, c.paused_at, c.paused_seconds, c.created_at, c.updated_at`;

export function campaignView(c: CampaignRow) {
  return {
    id: c.id,
    advertiserId: c.advertiser_id,
    name: c.name,
    goal: c.goal,
    status: c.status,
    creativeId: c.creative_id,
    card: c.card ?? {},
    markets: c.markets,
    weeks: c.weeks,
    startsOn: c.starts_on,
    endsOn: c.ends_on,
    priceCents: c.price_cents,
    creditCents: c.credit_cents,
    cashCents: c.cash_cents,
    promiseImpressions: c.promise_impressions,
    estimate: c.estimate ?? null,
    reviewNote: c.review_note,
    reviewedAt: c.reviewed_at,
    submittedAt: c.submitted_at,
    settledAt: c.settled_at,
    pausedAt: c.paused_at,
    /** Time inside its booked weeks the advertiser kept it paused; the delivery promise shrinks by that share. */
    pausedSeconds: c.paused_seconds,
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

interface LineRow { id: string; campaign_id: string; placement_id: string; slots: number }
const lineView = (l: LineRow) => ({ id: l.id, placementId: l.placement_id, slots: l.slots });

async function linesOf(db: Db, campaignIds: string[]): Promise<LineRow[]> {
  if (campaignIds.length === 0) return [];
  return db<LineRow[]>`
    SELECT l.id, l.campaign_id, l.placement_id, l.slots::int AS slots
      FROM ads.campaign_lines l JOIN ads.placements p ON p.id = l.placement_id
     WHERE l.campaign_id = ANY(${campaignIds}::uuid[]) ORDER BY p.sort, l.placement_id`;
}

async function creativeOf(db: Db, creativeId: string | null): Promise<CreativeRow | null> {
  if (!creativeId) return null;
  const [row] = await db<CreativeRow[]>`
    SELECT id, advertiser_id, name, spec, image_path, status, review_note, created_at FROM ads.creatives WHERE id = ${creativeId}`;
  return row ?? null;
}

// ── quotes and availability ────────────────────────────────────────────────
/** Units already held per placement × market × week, by campaigns that hold inventory. */
export async function soldUnits(db: Db, weekStarts: string[], exceptCampaignId?: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (weekStarts.length === 0) return out;
  const rows = await db<Array<{ placement_id: string; market: string; week_start: string; units: number }>>`
    SELECT b.placement_id, b.market, b.week_start::text AS week_start, sum(b.units)::int AS units
      FROM ads.bookings b JOIN ads.campaigns c ON c.id = b.campaign_id
     WHERE b.week_start = ANY(${weekStarts}::date[])
       AND c.status = ANY(${[...BOOKED_STATUSES]}::text[])
       ${exceptCampaignId ? db`AND c.id <> ${exceptCampaignId}` : db``}
     GROUP BY b.placement_id, b.market, b.week_start`;
  for (const r of rows) out.set(slotKey(r.placement_id, r.market, r.week_start), r.units);
  return out;
}

function priced(card: RateCard, lines: LineInput[], markets: string[], weekCount: number): Quote {
  try {
    return quote(card, lines, markets, weekCount);
  } catch (error) {
    if (error instanceof QuoteInputError) throw new ValidationError(error.message);
    throw error;
  }
}

const needsOf = (q: Quote): Need[] => q.rows.map((r) => ({ placementId: r.placementId, market: r.market, units: r.slots }));
const capacityOf = (card: RateCard) => new Map(card.placements.map((p) => [p.id, p.capacity]));

export function quoteView(q: Quote, weeks: WeekAvailability[]) {
  return {
    rows: q.rows,
    grossCents: q.grossCents,
    discountCents: q.discountCents,
    totalCents: q.totalCents,
    impressions: q.impressions,
    people: q.people,
    hours: q.hours,
    promiseImpressions: q.promiseImpressions,
    cpmCents: q.cpmCents,
    weeks,
  };
}

async function quoteWithCalendar(db: Db, card: RateCard, input: { lines: LineInput[]; markets: string[]; weeks: string[] }, today: string) {
  const q = priced(card, input.lines, input.markets, new Set(input.weeks).size);
  const sold = await soldUnits(db, upcomingWeeks(today));
  const weeks = availability({ today, needs: needsOf(q), markets: [...new Set(input.markets)], sold, capacity: capacityOf(card) });
  return { q, weeks };
}

// ── the campaigns service ──────────────────────────────────────────────────
type Fields = { lines: LineInput[]; markets: string[]; weeks: string[] };

function span(weeks: string[]): { startsOn: string | null; endsOn: string | null } {
  if (weeks.length === 0) return { startsOn: null, endsOn: null };
  const sorted = [...weeks].sort();
  return { startsOn: sorted[0], endsOn: addDays(sorted[sorted.length - 1], 6) };
}

/** Price and estimate a draft is saved with. Final numbers are computed again, under locks, when it is submitted. */
function draftNumbers(card: RateCard, f: Fields) {
  const q = priced(card, f.lines, f.markets, f.weeks.length);
  return { priceCents: q.totalCents, promise: q.promiseImpressions, estimate: estimateJson(q) };
}

function estimateJson(q: Quote): Json {
  return {
    impressions: q.impressions, people: q.people, hours: q.hours, estimatedImpressions: q.estimatedImpressions,
    grossCents: q.grossCents, discountCents: q.discountCents, cpmCents: q.cpmCents,
  } as unknown as Json;
}

async function assertCreativeOwned(db: Db, advertiserId: string, creativeId: string | null): Promise<void> {
  if (!creativeId) return;
  const [row] = await db`SELECT 1 FROM ads.creatives WHERE id = ${creativeId} AND advertiser_id = ${advertiserId}`;
  if (!row) throw new ValidationError('That creative does not belong to this company');
}

async function replaceLines(tx: Db, campaignId: string, lines: LineInput[]): Promise<void> {
  await tx`DELETE FROM ads.campaign_lines WHERE campaign_id = ${campaignId}`;
  for (const line of lines) {
    await tx`INSERT INTO ads.campaign_lines (campaign_id, placement_id, slots) VALUES (${campaignId}, ${line.placementId}, ${line.slots})`;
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
  return { campaign: campaignView(campaign), lines: lines.map(lineView), creative: creative ? creativeView(creative) : null, estimate: campaign.estimate ?? null };
}

const MAX_OPEN_DRAFTS = 200;
/** A report lists at most this many days (a campaign is 8 weeks at most) and this many keys per breakdown. */
const REPORT_DAYS = 120;
const REPORT_KEYS = 25;

export const adsCampaigns = {
  async quote(userId: string, advertiserId: string, body: QuoteBody) {
    await requireMember(sql, userId, advertiserId);
    refreshInventorySoon();
    const card = await getRateCard();
    const { q, weeks } = await quoteWithCalendar(sql, card, body, adsToday());
    return quoteView(q, weeks);
  },

  async list(userId: string, advertiserId: string) {
    await requireMember(sql, userId, advertiserId);
    const rows = await sql<Array<CampaignRow & { delivered: number }>>`
      SELECT ${campaignColumns(sql)},
             coalesce((SELECT sum(d.impressions) FROM ads.delivery d WHERE d.campaign_id = c.id), 0)::float8 AS delivered
        FROM ads.campaigns c WHERE c.advertiser_id = ${advertiserId}
       ORDER BY c.created_at DESC LIMIT 500`;
    const lines = await linesOf(sql, rows.map((r) => r.id));
    return {
      campaigns: rows.map((r) => ({
        ...campaignView(r),
        deliveredImpressions: r.delivered,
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

  async create(userId: string, advertiserId: string, body: CreateCampaignBody) {
    const { advertiser } = await requireMember(sql, userId, advertiserId, 'campaigns');
    assertNotBlocked(advertiser);
    const card = await getRateCard();
    const weeks = [...new Set(body.weeks)].sort();
    const markets = [...new Set(body.markets)];
    const numbers = draftNumbers(card, { lines: body.lines, markets, weeks });
    const { startsOn, endsOn } = span(weeks);
    return inTx(async (tx) => {
      await assertCreativeOwned(tx, advertiserId, body.creativeId);
      const [{ n }] = await tx<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM ads.campaigns WHERE advertiser_id = ${advertiserId} AND status = 'draft'`;
      if (n >= MAX_OPEN_DRAFTS) throw new ConflictError('Too many open drafts. Finish or cancel some first.');
      const [row] = await tx<CampaignRow[]>`
        INSERT INTO ads.campaigns AS c (advertiser_id, name, goal, creative_id, card, markets, weeks, starts_on, ends_on,
                                        price_cents, promise_impressions, estimate, created_by)
        VALUES (${advertiserId}, ${body.name}, ${body.goal}, ${body.creativeId}, ${tx.json(body.card as unknown as Json)},
                ${markets}::text[], ${weeks}::date[], ${startsOn}::date, ${endsOn}::date,
                ${numbers.priceCents}, ${numbers.promise}, ${tx.json(numbers.estimate)}, ${userId})
        RETURNING ${campaignColumns(tx)}`;
      await replaceLines(tx, row.id, body.lines);
      return detail(tx, row);
    });
  },

  /** Edit a draft. A rejected campaign ("changes needed") becomes a draft again when it is edited. */
  async patch(userId: string, campaignId: string, body: PatchCampaignBody) {
    const { advertiser } = await requireCampaignMember(sql, userId, campaignId, 'campaigns');
    assertNotBlocked(advertiser);
    const card = await getRateCard();
    return inTx(async (tx) => {
      const current = await lockCampaign(tx, campaignId);
      if (current.status !== 'draft' && current.status !== 'rejected') {
        throw new ConflictError('Only a draft can be edited');
      }
      if (body.creativeId !== undefined) await assertCreativeOwned(tx, current.advertiser_id, body.creativeId);
      const currentLines = (await linesOf(tx, [campaignId])).map((l) => ({ placementId: l.placement_id, slots: l.slots }));
      const lines = body.lines ?? currentLines;
      const weeks = body.weeks ? [...new Set(body.weeks)].sort() : current.weeks;
      const markets = body.markets ? [...new Set(body.markets)] : current.markets;
      const numbers = draftNumbers(card, { lines, markets, weeks });
      const { startsOn, endsOn } = span(weeks);
      const [row] = await tx<CampaignRow[]>`
        UPDATE ads.campaigns AS c SET
          name = ${body.name ?? current.name},
          goal = ${body.goal ?? current.goal},
          creative_id = ${body.creativeId !== undefined ? body.creativeId : current.creative_id},
          card = ${tx.json((body.card ?? current.card ?? {}) as unknown as Json)},
          markets = ${markets}::text[], weeks = ${weeks}::date[], starts_on = ${startsOn}::date, ends_on = ${endsOn}::date,
          price_cents = ${numbers.priceCents}, credit_cents = 0, cash_cents = 0,
          promise_impressions = ${numbers.promise}, estimate = ${tx.json(numbers.estimate)},
          status = 'draft', updated_at = now()
        WHERE c.id = ${campaignId}
        RETURNING ${campaignColumns(tx)}`;
      if (body.lines) await replaceLines(tx, campaignId, body.lines);
      return detail(tx, row);
    });
  },

  /**
   * Send a draft for review: hold the price (credit first, then cash) and book the weeks, or change nothing.
   * 409 INSUFFICIENT_FUNDS {shortCents} · 409 WEEK_UNAVAILABLE · 409 PRICE_CHANGED {totalCents}.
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
      if (campaign.weeks.length === 0) throw new ValidationError('Choose at least one week');
      const creative = await creativeOf(tx, campaign.creative_id);
      if (!creative || creative.advertiser_id !== campaign.advertiser_id) throw new ValidationError('Add a creative before sending the campaign');
      const placements = lines.map((l) => card.placements.find((p) => p.id === l.placement_id));
      if (placements.some((p) => p && (p.id === 'result' || p.id === 'home')) && !campaign.card?.headline?.trim()) {
        throw new ValidationError('Write a headline for the card');
      }
      if (campaign.weeks.some((w) => !weekOpen(w, today))) {
        throw new AppError('One of the chosen weeks can no longer be booked', 409, ErrorCode.ADS_WEEK_UNAVAILABLE, {
          weeks: campaign.weeks.filter((w) => !weekOpen(w, today)), reason: 'TOO_SOON',
        });
      }

      const q = priced(card, lines.map((l) => ({ placementId: l.placement_id, slots: l.slots })), campaign.markets, campaign.weeks.length);
      if (expectedTotalCents !== undefined && expectedTotalCents !== q.totalCents) {
        throw new AppError('The price has changed since you last saw it', 409, ErrorCode.ADS_PRICE_CHANGED, { totalCents: q.totalCents });
      }

      // One lock per placement × market × week, always in the same order, held to the end of the transaction.
      const keys = campaign.weeks.flatMap((w) => q.rows.map((r) => `ads:${slotKey(r.placementId, r.market, w)}`));
      await tx`
        SELECT pg_advisory_xact_lock(k.h)
          FROM (SELECT DISTINCT hashtextextended(key, 0) AS h FROM unnest(${keys}::text[]) AS key ORDER BY 1 OFFSET 0) k`;
      const sold = await soldUnits(tx, campaign.weeks, campaignId);
      const capacity = capacityOf(card);
      for (const week of campaign.weeks) {
        for (const row of q.rows) {
          const free = (capacity.get(row.placementId) ?? 0) - (sold.get(slotKey(row.placementId, row.market, week)) ?? 0);
          if (free < row.slots) {
            throw new AppError('One of the chosen weeks has just sold out', 409, ErrorCode.ADS_WEEK_UNAVAILABLE, {
              weekStart: week, market: row.market, placementId: row.placementId, free: Math.max(0, free), reason: 'SOLD_OUT',
            });
          }
        }
      }

      // Credit past its end date is taken back first: it cannot pay for an order.
      await sweepExpiredCredit(tx, advertiser.id, today);
      const pay = splitPayment(q.totalCents, await balanceOf(tx, advertiser.id));
      if (pay.shortCents > 0) {
        throw new AppError('Your balance does not cover this order', 409, ErrorCode.ADS_INSUFFICIENT_FUNDS, { shortCents: pay.shortCents });
      }

      await tx`DELETE FROM ads.bookings WHERE campaign_id = ${campaignId}`;
      const lineIdOf = new Map(lines.map((l) => [l.placement_id, l.id]));
      const bookings = bookingRows(q, campaign.weeks).map((b) => ({
        campaign_id: campaignId, line_id: lineIdOf.get(b.placementId)!, placement_id: b.placementId,
        market: b.market, week_start: b.weekStart, units: b.units, price_cents: b.priceCents,
      }));
      for (let i = 0; i < bookings.length; i += 500) {
        await tx`INSERT INTO ads.bookings ${tx(bookings.slice(i, i + 500), 'campaign_id', 'line_id', 'placement_id', 'market', 'week_start', 'units', 'price_cents')}`;
      }
      await writeLedger(tx, {
        advertiserId: advertiser.id, kind: 'hold', cashCents: -pay.cashCents, creditCents: -pay.creditCents,
        campaignId, note: `Order: ${campaign.name}`, createdBy: userId,
      });
      const { startsOn, endsOn } = span(campaign.weeks);
      const [row] = await tx<CampaignRow[]>`
        UPDATE ads.campaigns AS c SET
          status = 'review', price_cents = ${q.totalCents}, credit_cents = ${pay.creditCents}, cash_cents = ${pay.cashCents},
          promise_impressions = ${q.promiseImpressions}, estimate = ${tx.json(estimateJson(q))},
          starts_on = ${startsOn}::date, ends_on = ${endsOn}::date,
          submitted_at = ${now}, review_note = NULL, reviewed_at = NULL, reviewed_by = NULL, settled_at = NULL,
          brand = NULL, paused_at = NULL, paused_seconds = 0, updated_at = now()
        WHERE c.id = ${campaignId}
        RETURNING ${campaignColumns(tx)}`;
      await tx`UPDATE ads.creatives SET status = 'review', review_note = NULL WHERE id = ${creative.id} AND status IN ('draft', 'rejected')`;
      return { view: await detail(tx, row), advertiserName: advertiser.name, row };
    });
    adsEmails.staffNewOrder({
      id: campaignId, name: result.row.name, advertiserName: result.advertiserName,
      priceCents: result.row.price_cents, submittedAt: result.row.submitted_at ?? now,
    });
    return result.view;
  },

  /**
   * Cancel: the held money comes back exactly as it was taken and the weeks are freed. An order still waiting for
   * review can be cancelled at any time (it was never shown); an approved one only before its first day.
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
      const approved = campaign.status === 'scheduled' || campaign.status === 'paused';
      const notStarted = campaign.starts_on !== null && campaign.starts_on > today;
      if (campaign.status !== 'review' && !(approved && notStarted)) {
        throw new ConflictError('A campaign can only be cancelled before its first day');
      }
      const advertiser = await lockAdvertiser(tx, campaign.advertiser_id);
      await releaseHold(tx, advertiser, {
        campaignId, cashCents: campaign.cash_cents, creditCents: campaign.credit_cents,
        note: `Cancelled: ${campaign.name}`, createdBy: userId,
      }, today);
      await tx`DELETE FROM ads.bookings WHERE campaign_id = ${campaignId}`;
      const [row] = await tx<CampaignRow[]>`
        UPDATE ads.campaigns AS c SET status = 'cancelled', updated_at = now() WHERE c.id = ${campaignId} RETURNING ${campaignColumns(tx)}`;
      return detail(tx, row);
    });
  },

  /** Pause: nothing is shown and the clock of paused time starts. The promise shrinks by the time spent paused. */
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
      // Only time inside the booked weeks counts: pausing before the first day costs nothing.
      const paused = campaign.paused_seconds + (campaign.paused_at ? secondsInsideWeeks(campaign.weeks, campaign.paused_at, now) : 0);
      const [row] = await tx<CampaignRow[]>`
        UPDATE ads.campaigns AS c SET status = ${next}, paused_at = NULL, paused_seconds = ${Math.min(paused, 2_000_000_000)}, updated_at = now()
         WHERE c.id = ${campaignId} RETURNING ${campaignColumns(tx)}`;
      return detail(tx, row);
    });
  },

  async report(userId: string, campaignId: string, now: Date = new Date()) {
    await requireCampaignMember(sql, userId, campaignId);
    const [campaign] = await sql<CampaignRow[]>`SELECT ${campaignColumns(sql)} FROM ads.campaigns c WHERE c.id = ${campaignId}`;
    if (!campaign) throw new NotFoundError('Campaign not found');
    const daily = await sql<Array<{ day: string; impressions: number; shows: number; seconds: number; clicks: number; codes: number }>>`
      SELECT day::text AS day, sum(impressions)::float8 AS impressions, sum(shows)::float8 AS shows,
             sum(seconds_in_view)::float8 AS seconds, sum(clicks)::float8 AS clicks, sum(code_copies)::float8 AS codes
        FROM ads.delivery WHERE campaign_id = ${campaignId} GROUP BY day ORDER BY day DESC LIMIT ${REPORT_DAYS}`;
    daily.reverse();
    const by = async (column: 'game' | 'device' | 'market' | 'placement_id') => {
      const rows = await sql<Array<{ key: string; impressions: number }>>`
        SELECT ${sql(column)} AS key, sum(impressions)::float8 AS impressions
          FROM ads.delivery WHERE campaign_id = ${campaignId} GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${REPORT_KEYS}`;
      return rows.map((r) => ({ key: r.key, impressions: r.impressions }));
    };
    const [{ people }] = await sql<Array<{ people: number }>>`SELECT count(*)::int AS people FROM ads.viewers WHERE campaign_id = ${campaignId}`;
    const today = adsToday(now);
    const daysTotal = campaign.starts_on && campaign.ends_on ? daysBetween(campaign.starts_on, campaign.ends_on) + 1 : 0;
    const started = ['running', 'paused', 'done'].includes(campaign.status) && campaign.starts_on !== null && campaign.starts_on <= today;
    const daysElapsed = started ? Math.min(daysTotal, daysBetween(campaign.starts_on!, today) + 1) : 0;
    const sum = (pick: (r: (typeof daily)[number]) => number) => daily.reduce((a, r) => a + pick(r), 0);
    // Time the advertiser kept it paused (a pause still open counts up to now), and the promise for the time left:
    // the figure settlement holds the campaign to, so the report and the shortfall credit say the same thing.
    const pausedSeconds = campaign.paused_seconds + (campaign.paused_at ? secondsInsideWeeks(campaign.weeks, campaign.paused_at, now) : 0);
    return {
      totals: {
        people,
        impressions: sum((r) => r.impressions),
        shows: sum((r) => r.shows),
        secondsInView: sum((r) => r.seconds),
        clicks: sum((r) => r.clicks),
        codeCopies: sum((r) => r.codes),
      },
      promiseImpressions: campaign.promise_impressions,
      pausedSeconds,
      promiseDueImpressions: Math.round(campaign.promise_impressions * activeShare(campaign.weeks, pausedSeconds)),
      daysElapsed,
      daysTotal,
      daily: daily.map((r) => ({ day: r.day, impressions: r.impressions, shows: r.shows, secondsInView: r.seconds, clicks: r.clicks })),
      byGame: await by('game'),
      byDevice: await by('device'),
      byMarket: await by('market'),
      byPlacement: await by('placement_id'),
    };
  },

  // ── staff ──
  /** Campaigns waiting for review, oldest first, with everything a reviewer needs. */
  async queue() {
    const rows = await sql<Array<CampaignRow & { advertiser_name: string; advertiser_status: string }>>`
      SELECT ${campaignColumns(sql)}, a.name AS advertiser_name, a.status AS advertiser_status
        FROM ads.campaigns c JOIN ads.advertisers a ON a.id = c.advertiser_id
       WHERE c.status = 'review' ORDER BY c.submitted_at NULLS LAST, c.created_at LIMIT 200`;
    const lines = await linesOf(sql, rows.map((r) => r.id));
    const creativeIds = [...new Set(rows.map((r) => r.creative_id).filter((id): id is string => !!id))];
    const creatives = creativeIds.length === 0 ? [] : await sql<CreativeRow[]>`
      SELECT id, advertiser_id, name, spec, image_path, status, review_note, created_at FROM ads.creatives WHERE id = ANY(${creativeIds}::uuid[])`;
    return {
      campaigns: rows.map((r) => {
        const creative = creatives.find((c) => c.id === r.creative_id);
        return {
          campaign: campaignView(r),
          advertiser: { id: r.advertiser_id, name: r.advertiser_name, status: r.advertiser_status },
          lines: lines.filter((l) => l.campaign_id === r.id).map(lineView),
          creative: creative ? creativeView(creative) : null,
          priceCents: r.price_cents,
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
   * Turn an order down: one `release` row gives back exactly the held cash and credit, the weeks are freed.
   * Works for a campaign in review, and for a scheduled one that has not started (staff changing their mind).
   */
  async reject(staffId: string, campaignId: string, reason: string, now: Date = new Date()) {
    const today = adsToday(now);
    const result = await inTx(async (tx) => {
      const campaign = await lockCampaign(tx, campaignId);
      if (campaign.status === 'rejected') return { row: campaign, changed: false };
      const notStarted = campaign.status === 'scheduled' && campaign.starts_on !== null && campaign.starts_on > today;
      if (campaign.status !== 'review' && !notStarted) throw new ConflictError('Only a campaign that has not started can be rejected');
      const advertiser = await lockAdvertiser(tx, campaign.advertiser_id);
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
 * An order nobody reviewed before its first day: it cannot run as booked, so it is cancelled and the held money goes
 * back, instead of sitting locked until someone notices. Returns false when it was reviewed or cancelled meanwhile.
 */
export async function releaseUnreviewed(campaignId: string, now: Date = new Date()): Promise<boolean> {
  const today = adsToday(now);
  const released = await inTx(async (tx) => {
    const campaign = await lockCampaign(tx, campaignId);
    if (campaign.status !== 'review' || !campaign.starts_on || campaign.starts_on > today) return null;
    const advertiser = await lockAdvertiser(tx, campaign.advertiser_id);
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
    advertiserName: released.advertiserName, priceCents: released.campaign.price_cents,
  });
  return true;
}

/** CSV of a report's daily rows. */
export function reportCsv(daily: Array<{ day: string; impressions: number; shows: number; secondsInView: number; clicks: number }>): string {
  const lines = ['day,viewable_impressions,shows,seconds_in_view,clicks'];
  for (const r of daily) lines.push([r.day, r.impressions, r.shows, r.secondsInView, r.clicks].join(','));
  return `${lines.join('\n')}\n`;
}
