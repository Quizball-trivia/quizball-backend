/**
 * Billing: the wallet page, top-ups (card through Stripe Checkout, or a bank transfer staff confirm), and proposals
 * paid from the balance. A top-up is credited exactly once whoever reports it and however often: the top-up row is
 * locked, its status decides, and the ledger's "one row per top-up" index backs that up.
 */
import { randomInt } from 'node:crypto';
import type Stripe from 'stripe';
import { AppError, ConflictError, ErrorCode, ExternalServiceError, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { stripe } from '../store/stripe.js';
import { assertNotBlocked, assertVerified, requireMember } from './ads.access.js';
import { adsSiteUrl } from './ads.config.js';
import { adsEmails } from './ads.emails.js';
import { balanceOf, grantCredit, lockAdvertiser, walletOf, writeLedger } from './ads.money.js';
import { splitPayment } from './ads.pricing.js';
import { getRateCard, inTx, loadRateCard, type Db } from './ads.rate-card.js';
import type { TopupBody } from './ads.schemas.js';
import { adsToday } from './ads.weeks.js';

const MAX_PENDING_TOPUPS = 10;
const REFERENCE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export const ADS_TOPUP_KIND = 'ads_topup';

export function newReference(): string {
  let out = 'QBA-';
  for (let i = 0; i < 6; i += 1) out += REFERENCE_ALPHABET[randomInt(REFERENCE_ALPHABET.length)];
  return out;
}

interface TopupRow {
  id: string;
  advertiser_id: string;
  amount_cents: number;
  method: 'card' | 'bank';
  status: 'pending' | 'paid' | 'cancelled';
  reference: string;
  stripe_session_id: string | null;
  created_at: Date;
  paid_at: Date | null;
}
const topupColumns = (db: Db) => db`t.id, t.advertiser_id, t.amount_cents, t.method, t.status, t.reference, t.stripe_session_id, t.created_at, t.paid_at`;

export function topupView(t: TopupRow) {
  return {
    id: t.id, advertiserId: t.advertiser_id, amountCents: t.amount_cents, method: t.method, status: t.status,
    reference: t.reference, createdAt: t.created_at, paidAt: t.paid_at,
  };
}

interface ProposalRow {
  id: string;
  lead_id: string | null;
  advertiser_id: string;
  title: string;
  items: string[];
  price_cents: number;
  state: 'sent' | 'accepted' | 'declined';
  created_at: Date;
  accepted_at: Date | null;
}
const proposalColumns = (db: Db) => db`p.id, p.lead_id, p.advertiser_id, p.title, p.items, p.price_cents, p.state, p.created_at, p.accepted_at`;
export function proposalView(p: ProposalRow) {
  return {
    id: p.id, leadId: p.lead_id, advertiserId: p.advertiser_id, title: p.title, items: p.items,
    priceCents: p.price_cents, state: p.state, createdAt: p.created_at, acceptedAt: p.accepted_at,
  };
}

/**
 * Credit a top-up: cash in, and on the advertiser's first paid top-up a matching credit up to the cap.
 * Safe to call any number of times, from the webhook and from staff alike: only the call that moves the top-up from
 * not-paid to paid writes anything. `allowCancelled` is for Stripe, whose word that money arrived outranks our status.
 */
export async function settleTopupInTx(
  tx: Db,
  topupId: string,
  opts: { allowCancelled: boolean; paidBy: string | null; note: string; stripeSessionId?: string; now?: Date },
): Promise<{ topup: TopupRow; credited: boolean; matchCents: number }> {
  const [topup] = await tx<TopupRow[]>`SELECT ${topupColumns(tx)} FROM ads.topups t WHERE t.id = ${topupId} FOR UPDATE`;
  if (!topup) throw new NotFoundError('Top-up not found');
  if (topup.status === 'paid') return { topup, credited: false, matchCents: 0 };
  if (topup.status === 'cancelled' && !opts.allowCancelled) throw new ConflictError('This top-up was cancelled');
  const now = opts.now ?? new Date();
  const advertiser = await lockAdvertiser(tx, topup.advertiser_id);
  const card = await loadRateCard(tx);
  const written = await writeLedger(tx, {
    advertiserId: advertiser.id, kind: 'topup', cashCents: topup.amount_cents, topupId: topup.id,
    note: opts.note, createdBy: opts.paidBy,
  }, true);
  if (!written) return { topup, credited: false, matchCents: 0 };
  const [paid] = await tx<TopupRow[]>`
    UPDATE ads.topups AS t SET status = 'paid', paid_at = ${now},
           stripe_session_id = coalesce(t.stripe_session_id, ${opts.stripeSessionId ?? null})
     WHERE t.id = ${topup.id} RETURNING ${topupColumns(tx)}`;
  // First paid top-up only: matched dollar for dollar up to what is left of the cap.
  const [{ earlier }] = await tx<Array<{ earlier: number }>>`
    SELECT count(*)::int AS earlier FROM ads.topups WHERE advertiser_id = ${advertiser.id} AND status = 'paid' AND id <> ${topup.id}`;
  let matchCents = 0;
  if (earlier === 0) {
    const want = Math.min(topup.amount_cents, Math.max(0, card.settings.credits.matchCapCents - advertiser.match_used_cents));
    const granted = await grantCredit(tx, {
      advertiserId: advertiser.id, kind: 'match_credit', amountCents: want, topupId: topup.id,
      note: 'Matched first top-up', createdBy: null,
    }, adsToday(now), card.settings.credits.validDays);
    if (granted) {
      matchCents = want;
      await tx`UPDATE ads.advertisers SET match_used_cents = match_used_cents + ${want} WHERE id = ${advertiser.id}`;
    }
  }
  return { topup: paid, credited: true, matchCents };
}

function definitelyNotCreated(error: unknown): boolean {
  const type = typeof error === 'object' && error !== null ? (error as { type?: unknown }).type : undefined;
  return type === 'StripeInvalidRequestError' || type === 'StripeAuthenticationError' || type === 'StripePermissionError'
    || type === 'StripeIdempotencyError';
}

export const adsBilling = {
  async view(userId: string, advertiserId: string) {
    const { advertiser } = await requireMember(sql, userId, advertiserId);
    const card = await getRateCard();
    const ledger = await sql<Array<{ id: string; kind: string; cash_cents: number; credit_cents: number; note: string; campaign_id: string | null; created_at: Date }>>`
      SELECT id, kind, cash_cents, credit_cents, note, campaign_id, created_at
        FROM ads.ledger WHERE advertiser_id = ${advertiserId} ORDER BY created_at DESC, id LIMIT 500`;
    const topups = await sql<TopupRow[]>`
      SELECT ${topupColumns(sql)} FROM ads.topups t WHERE t.advertiser_id = ${advertiserId} ORDER BY t.created_at DESC LIMIT 200`;
    return {
      wallet: await walletOf(sql, advertiser, card.settings.credits.matchCapCents),
      ledger: ledger.map((l) => ({ id: l.id, kind: l.kind, cashCents: l.cash_cents, creditCents: l.credit_cents, note: l.note, campaignId: l.campaign_id, createdAt: l.created_at })),
      topups: topups.map(topupView),
    };
  },

  /**
   * Start a top-up. `bank`: a pending top-up with a reference to put on the transfer. `card`: a Stripe Checkout
   * session, or 503 CARD_UNAVAILABLE when Stripe is not configured (the client then offers a bank transfer).
   */
  async createTopup(user: { id: string; email: string | null }, advertiserId: string, body: TopupBody, client: Stripe | null = stripe) {
    const { advertiser } = await requireMember(sql, user.id, advertiserId, 'billing');
    assertNotBlocked(advertiser);
    if (body.method === 'card' && !client) {
      throw new AppError('Card payments are not available right now. You can pay by bank transfer.', 503, ErrorCode.ADS_CARD_UNAVAILABLE);
    }
    const topup = await inTx(async (tx) => {
      await lockAdvertiser(tx, advertiserId);
      const [{ pending }] = await tx<Array<{ pending: number }>>`
        SELECT count(*)::int AS pending FROM ads.topups WHERE advertiser_id = ${advertiserId} AND status = 'pending'`;
      if (pending >= MAX_PENDING_TOPUPS) throw new ConflictError('You have several top-ups waiting for payment. Pay or wait for those first.');
      const [row] = await tx<TopupRow[]>`
        INSERT INTO ads.topups AS t (advertiser_id, amount_cents, method, reference, created_by)
        VALUES (${advertiserId}, ${body.amountCents}, ${body.method}, ${newReference()}, ${user.id})
        RETURNING ${topupColumns(tx)}`;
      return row;
    });
    if (body.method === 'bank' || !client) {
      // Nothing is charged by a bank top-up: staff send the invoice by hand, so they must hear about it.
      adsEmails.staffBankTopup({ id: topup.id, advertiserName: advertiser.name, amountCents: topup.amount_cents, reference: topup.reference, requestedBy: user.email });
      return { topup: topupView(topup) };
    }

    const metadata = { kind: ADS_TOPUP_KIND, topupId: topup.id, advertiserId };
    const params: Stripe.Checkout.SessionCreateParams = {
      mode: 'payment',
      // Instant methods only: a completed session then always means paid.
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'usd',
          unit_amount: topup.amount_cents,
          product_data: { name: 'QuizBall Ads balance top-up', description: `${advertiser.name} · ${topup.reference}` },
        },
        quantity: 1,
      }],
      metadata,
      payment_intent_data: { metadata, ...(user.email ? { receipt_email: user.email } : {}) },
      ...(user.email ? { customer_email: user.email } : {}),
      success_url: `${adsSiteUrl()}/app/billing?topup=success&ref=${topup.reference}`,
      cancel_url: `${adsSiteUrl()}/app/billing?topup=cancelled&ref=${topup.reference}`,
    };
    const create = () => client.checkout.sessions.create(params, { idempotencyKey: `qb-ads-topup-${topup.id}` });
    try {
      const session = await create().catch((error) => (definitelyNotCreated(error) ? Promise.reject(error) : create()));
      if (!session.url) throw new ExternalServiceError('The payment page could not be opened');
      await sql`UPDATE ads.topups SET stripe_session_id = ${session.id} WHERE id = ${topup.id} AND stripe_session_id IS NULL`;
      return { topup: topupView({ ...topup, stripe_session_id: session.id }), checkoutUrl: session.url };
    } catch (error) {
      logger.error({ err: error, topupId: topup.id }, 'Ads top-up: Stripe Checkout session could not be created');
      // Only a definite "not created" closes the top-up; otherwise a session may exist and a payment still counts.
      if (definitelyNotCreated(error) || error instanceof ExternalServiceError) {
        await sql`UPDATE ads.topups SET status = 'cancelled' WHERE id = ${topup.id} AND status = 'pending'`.catch(() => undefined);
      }
      throw new ExternalServiceError('The payment page could not be opened. Try again or pay by bank transfer.');
    }
  },

  /**
   * A Stripe Checkout event for a session marked `kind=ads_topup`. Idempotent: Stripe repeats events.
   * Throws only when the event should be retried.
   */
  async handleStripeEvent(event: Pick<Stripe.Event, 'id' | 'type'>, session: Stripe.Checkout.Session): Promise<void> {
    const topupId = session.metadata?.topupId;
    if (!topupId || !/^[0-9a-f-]{36}$/i.test(topupId)) {
      logger.warn({ eventId: event.id, sessionId: session.id }, 'Ads top-up event without a top-up id; ignored');
      return;
    }
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      // A delayed method completes unpaid first; it is credited on async_payment_succeeded.
      if (session.payment_status !== 'paid') return;
      const [topup] = await sql<Array<{ amount_cents: number }>>`SELECT amount_cents FROM ads.topups WHERE id = ${topupId}`;
      if (!topup) {
        logger.error({ eventId: event.id, sessionId: session.id, topupId }, 'Ads top-up paid on Stripe but unknown here');
        return;
      }
      if (session.currency?.toLowerCase() !== 'usd' || session.amount_total !== topup.amount_cents) {
        // Never credit an amount Stripe did not collect. Left pending for staff to look at.
        logger.error({ eventId: event.id, sessionId: session.id, topupId, amountTotal: session.amount_total, currency: session.currency }, 'Ads top-up: paid amount does not match the top-up; not credited');
        return;
      }
      const result = await inTx((tx) => settleTopupInTx(tx, topupId, {
        allowCancelled: true, paidBy: null, note: 'Card payment', stripeSessionId: session.id,
      }));
      if (result.credited) logger.info({ topupId, matchCents: result.matchCents }, 'Ads top-up credited from Stripe');
      return;
    }
    if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
      await sql`UPDATE ads.topups SET status = 'cancelled' WHERE id = ${topupId} AND status = 'pending' AND method = 'card'`;
    }
  },

  // ── proposals ──
  async listProposals(userId: string, advertiserId: string) {
    await requireMember(sql, userId, advertiserId);
    const rows = await sql<ProposalRow[]>`
      SELECT ${proposalColumns(sql)} FROM ads.proposals p WHERE p.advertiser_id = ${advertiserId} ORDER BY p.created_at DESC LIMIT 200`;
    return { proposals: rows.map(proposalView) };
  },

  /** Accept a proposal: its price is taken from the balance like an order (credit first, then cash). Once only. */
  async acceptProposal(userId: string, proposalId: string) {
    const [found] = await sql<Array<{ advertiser_id: string }>>`
      SELECT p.advertiser_id FROM ads.proposals p JOIN ads.members m ON m.advertiser_id = p.advertiser_id
       WHERE p.id = ${proposalId} AND m.user_id = ${userId}`;
    if (!found) throw new NotFoundError('Proposal not found');
    await requireMember(sql, userId, found.advertiser_id, 'campaigns');
    return inTx(async (tx) => {
      const [proposal] = await tx<ProposalRow[]>`SELECT ${proposalColumns(tx)} FROM ads.proposals p WHERE p.id = ${proposalId} FOR UPDATE`;
      if (!proposal) throw new NotFoundError('Proposal not found');
      if (proposal.state === 'accepted') return proposalView(proposal);
      if (proposal.state !== 'sent') throw new ConflictError('This proposal is closed');
      const advertiser = await lockAdvertiser(tx, proposal.advertiser_id);
      assertVerified(advertiser);
      const pay = splitPayment(proposal.price_cents, await balanceOf(tx, advertiser.id));
      if (pay.shortCents > 0) {
        throw new AppError('Your balance does not cover this proposal', 409, ErrorCode.ADS_INSUFFICIENT_FUNDS, { shortCents: pay.shortCents });
      }
      if (proposal.price_cents > 0) {
        await writeLedger(tx, {
          advertiserId: advertiser.id, kind: 'hold', cashCents: -pay.cashCents, creditCents: -pay.creditCents,
          note: `Proposal: ${proposal.title}`, createdBy: userId,
        });
      }
      const [row] = await tx<ProposalRow[]>`
        UPDATE ads.proposals AS p SET state = 'accepted', accepted_at = now() WHERE p.id = ${proposalId} RETURNING ${proposalColumns(tx)}`;
      if (proposal.lead_id) await tx`UPDATE ads.leads SET stage = 'won' WHERE id = ${proposal.lead_id}`;
      return proposalView(row);
    });
  },
};
