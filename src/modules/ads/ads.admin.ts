/** Staff side of QuizBall Ads (CMS): overview, inventory, advertisers, invites, leads, proposals, top-ups, the rate card. */
import { randomBytes } from 'node:crypto';
import { ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import type { Json } from '../../db/types.js';
import { sql } from '../../db/index.js';
import { advertiserColumns, type AdvertiserRow } from './ads.access.js';
import { advertiserView } from './ads.accounts.js';
import { proposalView, settleTopupInTx, topupView } from './ads.billing.js';
import { adsSiteUrl } from './ads.config.js';
import { adsEmails } from './ads.emails.js';
import { grantCredit, lockAdvertiser, pilotCreditCents } from './ads.money.js';
import { plannedCells } from './ads.campaigns.js';
import { cellSpendCents, cpmCentsOf, plannedInside, weeklyImpressions } from './ads.pricing.js';
import { clearRateCardCache, getRateCard, inTx, loadRateCard, SETTING_KEYS } from './ads.rate-card.js';
import type { CreateInviteBody, CreateProposalBody, PutRateCardBody } from './ads.schemas.js';
import { clearServeCache, marketFor } from './ads.serve.js';
import { BOOKED_STATUSES } from './ads.types.js';
import { addDays, adsToday, upcomingWeeks } from './ads.weeks.js';

export function inviteSlug(company: string): string {
  const base = company.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '') || 'company';
  // The suffix keeps a link from being guessed from the company name alone.
  return `${base}-${randomBytes(4).toString('hex')}`;
}

export const adsAdmin = {
  async overview(now: Date = new Date()) {
    const card = await getRateCard();
    const today = adsToday(now);
    const [totals] = await sql<Array<{ booked: number; queue: number; leads: number; advertisers: number }>>`
      SELECT
        (SELECT coalesce(sum(price_cents), 0) FROM ads.campaigns WHERE status = ANY(${[...BOOKED_STATUSES]}::text[]))::float8 AS booked,
        (SELECT count(*) FROM ads.campaigns WHERE status = 'review')::int AS queue,
        (SELECT count(*) FROM ads.leads WHERE stage = 'new')::int AS leads,
        (SELECT count(*) FROM ads.advertisers)::int AS advertisers`;

    // Spend of the last 30 days, cell by cell: what the cell has spent by now less what it had spent before them.
    const since = addDays(today, -29);
    const recent = await sql<Array<{ budget: number; cpm: number; total: number; before: number }>>`
      SELECT b.price_cents AS budget, b.cpm_cents AS cpm, sum(d.impressions)::float8 AS total,
             coalesce(sum(d.impressions) FILTER (WHERE d.day < ${since}::date), 0)::float8 AS before
        FROM ads.bookings b JOIN ads.delivery d ON d.line_id = b.line_id AND d.market = b.market
       GROUP BY b.id, b.price_cents, b.cpm_cents
      HAVING max(d.day) >= ${since}::date`;
    const spentCents30 = recent.reduce((sum, c) => sum + cellSpendCents(c.budget, c.cpm, c.total) - cellSpendCents(c.budget, c.cpm, c.before), 0);

    // Board sell-through of the next 7 days: planned impressions against the part of the forecast that is on sale.
    const boards = card.placements.find((p) => p.id === 'boards');
    const until = addDays(today, 6);
    let planned = 0;
    let onSale = 0;
    if (boards) {
      const cells = await plannedCells(sql, { from: today, to: until, placementIds: [boards.id] });
      for (const m of card.markets.filter((x) => x.enabled)) {
        planned += plannedInside(cells, boards.id, m.code, today, until);
        onSale += weeklyImpressions(boards, m.code, card.inventory) * card.settings.estimate.inViewRate * card.settings.pacing.sellableShare;
      }
    }
    return {
      bookedCents: totals.booked,
      spentCents30,
      boardSellThrough: onSale > 0 ? Math.min(1, Math.round((planned / onSale) * 10000) / 10000) : 0,
      queueCount: totals.queue,
      newLeads: totals.leads,
      advertisers: totals.advertisers,
    };
  },

  /** Viewable impressions per market for the next 8 weeks: the forecast, and what campaigns that hold a budget plan to take. */
  async inventory(placementId: string, now: Date = new Date()) {
    const card = await getRateCard();
    const placement = card.placements.find((p) => p.id === placementId);
    if (!placement) throw new NotFoundError('Placement not found');
    const weeks = upcomingWeeks(adsToday(now));
    const cells = await plannedCells(sql, { from: weeks[0], to: addDays(weeks[weeks.length - 1], 6), placementIds: [placement.id] });
    return {
      weeks,
      rows: card.markets.map((m) => {
        const forecast = Math.round(weeklyImpressions(placement, m.code, card.inventory) * card.settings.estimate.inViewRate);
        return {
          market: m.code,
          name: m.name,
          cpmCents: cpmCentsOf(placement, m),
          forecast: weeks.map(() => forecast),
          planned: weeks.map((w) => Math.round(plannedInside(cells, placement.id, m.code, w, addDays(w, 6)))),
        };
      }),
    };
  },

  async advertisers() {
    const card = await getRateCard();
    const rows = await sql<Array<AdvertiserRow & { invite_market: string | null; invite_credit: number | null; booked: number; spent: number; cash: number; credit: number; owner_email: string | null }>>`
      SELECT ${advertiserColumns(sql)}, i.market AS invite_market, i.credit_cents AS invite_credit,
             (SELECT coalesce(sum(c.price_cents), 0) FROM ads.campaigns c
               WHERE c.advertiser_id = a.id AND c.status = ANY(${[...BOOKED_STATUSES]}::text[]))::float8 AS booked,
             (SELECT coalesce(sum(c.spent_cents), 0) FROM ads.campaigns c WHERE c.advertiser_id = a.id)::float8 AS spent,
             (SELECT coalesce(sum(l.cash_cents), 0) FROM ads.ledger l WHERE l.advertiser_id = a.id)::int AS cash,
             (SELECT coalesce(sum(l.credit_cents), 0) FROM ads.ledger l WHERE l.advertiser_id = a.id)::int AS credit,
             (SELECT u.email FROM ads.members m JOIN public.users u ON u.id = m.user_id
               WHERE m.advertiser_id = a.id AND m.role = 'owner' ORDER BY m.created_at LIMIT 1) AS owner_email
        FROM ads.advertisers a LEFT JOIN ads.invites i ON i.id = a.invite_id
       ORDER BY a.created_at DESC LIMIT 1000`;
    return {
      advertisers: rows.map((r) => ({
        ...advertiserView(r),
        market: r.invite_market ?? marketFor(r.country, card.markets),
        ownerEmail: r.owner_email,
        /** Budgets held by campaigns in review, scheduled, running or paused. */
        bookedCents: r.booked,
        /** Charged so far: closed campaigns, plus running ones as of the last settlement pass. */
        spentCents: r.spent,
        balance: { cashCents: r.cash, creditCents: r.credit },
        // What passing the business check will release (the same amount `verify` grants); 0 once it is done.
        pendingPilotCreditCents: r.status === 'pending' ? (r.invite_credit ?? card.settings.credits.pilotDefaultCents) : 0,
      })),
    };
  },

  /**
   * The business check passed: `active`, and the pilot credit (the invite's, or the default) is released, once.
   * Verifying again, or un-blocking, never pays the credit a second time.
   */
  async verify(staffId: string, advertiserId: string, now: Date = new Date()) {
    const result = await inTx(async (tx) => {
      const advertiser = await lockAdvertiser(tx, advertiserId);
      if (advertiser.status === 'active') return { changed: false, creditCents: 0, validDays: 0, name: advertiser.name };
      const card = await loadRateCard(tx);
      await tx`
        UPDATE ads.advertisers SET status = 'active', verified_at = coalesce(verified_at, ${now}), verified_by = coalesce(verified_by, ${staffId})
         WHERE id = ${advertiserId}`;
      const amount = await pilotCreditCents(tx, advertiser.invite_id, card.settings.credits.pilotDefaultCents);
      const granted = await grantCredit(tx, {
        advertiserId, kind: 'pilot_credit', amountCents: amount, note: 'Welcome credit', createdBy: staffId,
      }, adsToday(now), card.settings.credits.validDays);
      return { changed: true, creditCents: granted ? amount : 0, validDays: card.settings.credits.validDays, name: advertiser.name };
    });
    if (result.changed) adsEmails.advertiserVerified({ id: advertiserId, name: result.name, creditCents: result.creditCents, validDays: result.validDays });
    return adsAdmin.advertiser(advertiserId);
  },

  async block(advertiserId: string) {
    const rows = await sql`UPDATE ads.advertisers SET status = 'blocked' WHERE id = ${advertiserId} RETURNING id`;
    if (rows.length === 0) throw new NotFoundError('Advertiser not found');
    // Its running campaigns stop being served on every replica within a minute; here at once.
    clearServeCache();
    return adsAdmin.advertiser(advertiserId);
  },

  async advertiser(advertiserId: string) {
    const [row] = await sql<AdvertiserRow[]>`SELECT ${advertiserColumns(sql)} FROM ads.advertisers a WHERE a.id = ${advertiserId}`;
    if (!row) throw new NotFoundError('Advertiser not found');
    return advertiserView(row);
  },

  /** Goodwill credit, granted by hand. */
  async credit(staffId: string, advertiserId: string, amountCents: number, note: string, now: Date = new Date(), key?: string) {
    const credited = await inTx(async (tx) => {
      await lockAdvertiser(tx, advertiserId);
      const card = await loadRateCard(tx);
      // With a key, a retried request finds its row already there and credits nothing.
      return grantCredit(tx, { advertiserId, kind: 'goodwill_credit', amountCents, note, createdBy: staffId, ref: key ?? null }, adsToday(now), card.settings.credits.validDays);
    });
    return { ...(await adsAdmin.advertiser(advertiserId)), credited };
  },

  /** Lift a block: back to `active` when the business check was passed before, else to `pending`. */
  async unblock(advertiserId: string) {
    const rows = await sql`
      UPDATE ads.advertisers SET status = CASE WHEN verified_at IS NULL THEN 'pending' ELSE 'active' END
       WHERE id = ${advertiserId} AND status = 'blocked' RETURNING id`;
    if (rows.length > 0) clearServeCache();
    return adsAdmin.advertiser(advertiserId);
  },

  // ── invites ──
  async invites() {
    const rows = await sql<Array<{ id: string; slug: string; company: string; market: string; credit_cents: number; brand: unknown; created_at: Date; opened_at: Date | null; advertiser_id: string | null }>>`
      SELECT id, slug, company, market, credit_cents, brand, created_at, opened_at, advertiser_id FROM ads.invites ORDER BY created_at DESC LIMIT 500`;
    return {
      invites: rows.map((r) => ({
        id: r.id, slug: r.slug, url: `${adsSiteUrl()}/for/${r.slug}`, company: r.company, market: r.market, creditCents: r.credit_cents,
        brand: r.brand ?? {}, createdAt: r.created_at, openedAt: r.opened_at, advertiserId: r.advertiser_id,
      })),
    };
  },

  async createInvite(staffId: string, body: CreateInviteBody) {
    const card = await getRateCard();
    if (!card.markets.some((m) => m.code === body.market)) throw new ValidationError('Unknown market');
    const slug = inviteSlug(body.company);
    await sql`
      INSERT INTO ads.invites (slug, company, market, credit_cents, brand, created_by)
      VALUES (${slug}, ${body.company}, ${body.market}, ${body.creditCents}, ${sql.json((body.brand ?? {}) as unknown as Json)}, ${staffId})`;
    return { slug, url: `${adsSiteUrl()}/for/${slug}` };
  },

  // ── leads and proposals ──
  async leads() {
    const rows = await sql<Array<{ id: string; advertiser_id: string | null; company: string; email: string; wants: string[]; budget: string; notes: string; stage: string; created_at: Date }>>`
      SELECT id, advertiser_id, company, email, wants, budget, notes, stage, created_at FROM ads.leads ORDER BY created_at DESC LIMIT 1000`;
    return { leads: rows.map((r) => ({ id: r.id, advertiserId: r.advertiser_id, company: r.company, email: r.email, wants: r.wants, budget: r.budget, notes: r.notes, stage: r.stage, createdAt: r.created_at })) };
  },

  async setLeadStage(leadId: string, stage: string) {
    const [row] = await sql<Array<{ id: string; stage: string }>>`UPDATE ads.leads SET stage = ${stage} WHERE id = ${leadId} RETURNING id, stage`;
    if (!row) throw new NotFoundError('Lead not found');
    return row;
  },

  async createProposal(staffId: string, body: CreateProposalBody) {
    return inTx(async (tx) => {
      const [advertiser] = await tx`SELECT 1 FROM ads.advertisers WHERE id = ${body.advertiserId}`;
      if (!advertiser) throw new ValidationError('Unknown advertiser');
      if (body.leadId) {
        const [lead] = await tx`SELECT 1 FROM ads.leads WHERE id = ${body.leadId}`;
        if (!lead) throw new ValidationError('Unknown lead');
        await tx`UPDATE ads.leads SET stage = 'proposal', advertiser_id = coalesce(advertiser_id, ${body.advertiserId}) WHERE id = ${body.leadId} AND stage = 'new'`;
      }
      const [row] = await tx<Parameters<typeof proposalView>[0][]>`
        INSERT INTO ads.proposals AS p (lead_id, advertiser_id, title, items, price_cents, created_by)
        VALUES (${body.leadId ?? null}, ${body.advertiserId}, ${body.title}, ${body.items}::text[], ${body.priceCents}, ${staffId})
        RETURNING p.id, p.lead_id, p.advertiser_id, p.title, p.items, p.price_cents, p.state, p.created_at, p.accepted_at`;
      return proposalView(row);
    });
  },

  // ── top-ups ──
  async topups(status?: string) {
    const rows = await sql<Array<Parameters<typeof topupView>[0] & { advertiser_name: string }>>`
      SELECT t.id, t.advertiser_id, t.amount_cents, t.method, t.status, t.reference, t.stripe_session_id, t.created_at, t.paid_at,
             a.name AS advertiser_name
        FROM ads.topups t JOIN ads.advertisers a ON a.id = t.advertiser_id
       WHERE ${status ? sql`t.status = ${status}` : sql`true`}
       ORDER BY t.created_at DESC LIMIT 500`;
    return { topups: rows.map((r) => ({ ...topupView(r), advertiserName: r.advertiser_name })) };
  },

  /** A bank transfer arrived. A second click changes nothing. Card top-ups are confirmed by Stripe, not by hand. */
  async markTopupPaid(staffId: string, topupId: string) {
    const result = await inTx(async (tx) => {
      const [topup] = await tx<Array<{ method: string }>>`SELECT method FROM ads.topups WHERE id = ${topupId}`;
      if (!topup) throw new NotFoundError('Top-up not found');
      if (topup.method !== 'bank') throw new ConflictError('Card payments are confirmed by the payment provider');
      return settleTopupInTx(tx, topupId, { allowCancelled: false, paidBy: staffId, note: 'Bank transfer' });
    });
    return { topup: topupView(result.topup), credited: result.credited, matchCents: result.matchCents };
  },

  // ── rate card ──
  async rateCard() {
    const card = await loadRateCard(sql);
    return { placements: card.placements, markets: card.markets, settings: card.settings, inventory: card.inventory };
  },

  /** Change the CPMs, tiers, what is on sale, and the settings. A campaign already sent keeps the CPMs it was sent with. */
  async putRateCard(staffId: string, body: PutRateCardBody) {
    await inTx(async (tx) => {
      for (const p of body.placements) {
        const rows = await tx`UPDATE ads.placements SET rates = ${p.rates}::int[], enabled = ${p.enabled} WHERE id = ${p.id} RETURNING id`;
        if (rows.length === 0) throw new ValidationError(`Unknown placement "${p.id}"`);
      }
      for (const m of body.markets) {
        const rows = await tx`UPDATE ads.markets SET tier = ${m.tier}, enabled = ${m.enabled} WHERE code = ${m.code} RETURNING code`;
        if (rows.length === 0) throw new ValidationError(`Unknown market "${m.code}"`);
      }
      for (const key of SETTING_KEYS) {
        const value = body.settings?.[key];
        if (value === undefined) continue;
        await tx`
          INSERT INTO ads.settings (key, value, updated_at, updated_by) VALUES (${key}, ${tx.json(value as unknown as Json)}, now(), ${staffId})
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`;
      }
    });
    clearRateCardCache();
    clearServeCache();
    return adsAdmin.rateCard();
  },
};
