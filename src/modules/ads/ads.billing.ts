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
import { config } from '../../core/config.js';
import { stripe } from '../store/stripe.js';
import { checkoutConfigured, verifyStripeAccount } from '../store/stripe-mode.js';
import { assertNotBlocked, assertVerified, requireMember } from './ads.access.js';
import { adsSiteUrl } from './ads.config.js';
import { adsEmails } from './ads.emails.js';
import { balanceOf, grantCredit, lockAdvertiser, sweepExpiredCredit, walletOf, writeLedger } from './ads.money.js';
import { splitPayment } from './ads.pricing.js';
import { getRateCard, inTx, loadRateCard, type Db } from './ads.rate-card.js';
import type { TopupBody } from './ads.schemas.js';
import { adsToday } from './ads.weeks.js';

const MAX_PENDING_TOPUPS = 10;
const REFERENCE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export const ADS_TOPUP_KIND = 'ads_topup';

/**
 * Whether a card payment can be both taken and credited: the Stripe client, the store's own checkout check (right
 * key for this environment, account id, return addresses), and a webhook secret the app mounts the webhook with.
 * Without the webhook a card would be charged and the balance never topped up, so then cards are simply off.
 */
export function cardTopupsConfigured(): boolean {
  return cardGate({ hasClient: !!stripe, webhookSecret: config.STRIPE_WEBHOOK_SECRET, nodeEnv: config.NODE_ENV, checkoutOk: checkoutConfigured() });
}

/** The rule behind `cardTopupsConfigured`, on plain values. The webhook condition is the one app.ts mounts it under. */
export function cardGate(input: { hasClient: boolean; webhookSecret: string | undefined; nodeEnv: string; checkoutOk: boolean }): boolean {
  const webhookMounted = !!input.webhookSecret && (input.nodeEnv === 'local' || input.webhookSecret.startsWith('whsec_'));
  return input.hasClient && webhookMounted && input.checkoutOk;
}

/** Dispute states in which the bank has taken the money back (an inquiry, `warning_*`, has not; `won` returned it). */
const DISPUTE_WITHDRAWN: ReadonlySet<string> = new Set(['needs_response', 'under_review', 'lost']);

type ReversalClient = {
  charges: { list(params: { payment_intent: string; limit: number }): Promise<{ data: Array<{ status: string; amount_refunded: number }> }> };
  disputes: { list(params: { payment_intent: string; limit: number }): Promise<{ data: Array<{ status: string; amount: number }> }> };
};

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
  opts: { allowCancelled: boolean; paidBy: string | null; note: string; stripeSessionId?: string; stripePaymentIntentId?: string | null; now?: Date },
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
           stripe_session_id = coalesce(t.stripe_session_id, ${opts.stripeSessionId ?? null}),
           stripe_payment_intent_id = coalesce(t.stripe_payment_intent_id, ${opts.stripePaymentIntentId ?? null})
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
  async createTopup(
    user: { id: string; email: string | null },
    advertiserId: string,
    body: TopupBody,
    client: Stripe | null = cardTopupsConfigured() ? stripe : null,
  ) {
    const { advertiser } = await requireMember(sql, user.id, advertiserId, 'billing');
    assertNotBlocked(advertiser);
    const cardUnavailable = () => new AppError('Card payments are not available right now. You can pay by bank transfer.', 503, ErrorCode.ADS_CARD_UNAVAILABLE);
    if (body.method === 'card') {
      if (!client) throw cardUnavailable();
      // The key must belong to the account whose webhook we listen to, or the payment would never be reported here.
      await verifyStripeAccount(client).catch((error: unknown) => {
        logger.error({ err: error }, 'Ads top-up: Stripe account check failed; card payments refused');
        throw cardUnavailable();
      });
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
      // The balance is in US dollars: the payer is charged exactly the amount asked, never a converted one.
      adaptive_pricing: { enabled: false },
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
        adsEmails.staffTopupMismatch({ topupId, sessionId: session.id, expectedCents: topup.amount_cents, paidAmount: session.amount_total ?? null, currency: session.currency ?? null });
        return;
      }
      const result = await inTx((tx) => settleTopupInTx(tx, topupId, {
        allowCancelled: true, paidBy: null, note: 'Card payment', stripeSessionId: session.id,
        stripePaymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null,
      }));
      if (result.credited) logger.info({ topupId, matchCents: result.matchCents }, 'Ads top-up credited from Stripe');
      return;
    }
    if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
      await sql`UPDATE ads.topups SET status = 'cancelled' WHERE id = ${topupId} AND status = 'pending' AND method = 'card'`;
    }
  },

  /** Cancel a top-up nobody has paid, so it stops counting against the number that may be open at once. */
  async cancelTopup(userId: string, advertiserId: string, topupId: string, client: Pick<Stripe, 'checkout'> | null = stripe) {
    await requireMember(sql, userId, advertiserId, 'billing');
    const topup = await inTx(async (tx) => {
      const [row] = await tx<TopupRow[]>`
        SELECT ${topupColumns(tx)} FROM ads.topups t WHERE t.id = ${topupId} AND t.advertiser_id = ${advertiserId} FOR UPDATE`;
      if (!row) throw new NotFoundError('Top-up not found');
      if (row.status === 'cancelled') return row;
      if (row.status !== 'pending') throw new ConflictError('This top-up was already paid');
      const [cancelled] = await tx<TopupRow[]>`
        UPDATE ads.topups AS t SET status = 'cancelled' WHERE t.id = ${topupId} RETURNING ${topupColumns(tx)}`;
      return cancelled;
    });
    // Close the payment page too. If it was paid in the same moment, the webhook still credits it.
    if (topup.method === 'card' && topup.stripe_session_id && client) {
      await client.checkout.sessions.expire(topup.stripe_session_id).catch((error: unknown) =>
        logger.warn({ err: error, topupId }, 'Ads top-up: the Checkout session could not be expired'));
    }
    return { topup: topupView(topup) };
  },

  /** Whether a Stripe payment is an ads top-up. Never throws: when in doubt the event stays on the player path. */
  async ownsPayment(paymentIntentId: string): Promise<boolean> {
    try {
      const rows = await sql`SELECT 1 FROM ads.topups WHERE stripe_payment_intent_id = ${paymentIntentId}`;
      return rows.length > 0;
    } catch {
      return false;
    }
  },

  /**
   * A refund or a dispute on a card top-up. Like the store's reconciler, the event only says "look again": what the
   * card got back in total is read from Stripe now, and the ledger is moved to match it with one `refund` row for the
   * difference. So repeats, events out of order, a refund that later fails and a dispute that is won all end in
   * Stripe's current state, and running it twice writes nothing the second time.
   *
   * Cash goes down by what was returned (it may go below zero when the money was already spent: staff are told).
   * The match credit that top-up earned is taken back in the same proportion, but never below zero credit.
   */
  async handleStripeReversal(event: Pick<Stripe.Event, 'id' | 'type'>, paymentIntentId: string, client: ReversalClient, now: Date = new Date()): Promise<void> {
    const [charges, disputes] = await Promise.all([
      client.charges.list({ payment_intent: paymentIntentId, limit: 20 }),
      client.disputes.list({ payment_intent: paymentIntentId, limit: 20 }),
    ]);
    const refunded = charges.data.filter((c) => c.status === 'succeeded').reduce((n, c) => n + c.amount_refunded, 0);
    const disputed = disputes.data.filter((d) => DISPUTE_WITHDRAWN.has(d.status)).reduce((n, d) => n + d.amount, 0);
    const today = adsToday(now);
    const moved = await inTx(async (tx) => {
      const [topup] = await tx<TopupRow[]>`
        SELECT ${topupColumns(tx)} FROM ads.topups t WHERE t.stripe_payment_intent_id = ${paymentIntentId} FOR UPDATE`;
      // Not ours, or never credited: nothing to take back.
      if (!topup || topup.status !== 'paid') return null;
      const advertiser = await lockAdvertiser(tx, topup.advertiser_id);
      const reversed = Math.min(topup.amount_cents, Math.max(0, refunded + disputed));
      const [done] = await tx<Array<{ cash: number; credit: number }>>`
        SELECT coalesce(-sum(cash_cents), 0)::float8 AS cash, coalesce(-sum(credit_cents), 0)::float8 AS credit
          FROM ads.ledger WHERE topup_id = ${topup.id} AND kind = 'refund'`;
      const [match] = await tx<Array<{ cents: number }>>`
        SELECT coalesce(sum(credit_cents), 0)::float8 AS cents FROM ads.ledger WHERE topup_id = ${topup.id} AND kind = 'match_credit'`;
      const cashDelta = reversed - done.cash;
      let creditDelta = Math.round((match.cents * reversed) / topup.amount_cents) - done.credit;
      if (creditDelta > 0) {
        await sweepExpiredCredit(tx, advertiser.id, today);
        creditDelta = Math.min(creditDelta, Math.max(0, (await balanceOf(tx, advertiser.id)).creditCents));
      }
      if (cashDelta === 0 && creditDelta === 0) return null;
      await writeLedger(tx, {
        advertiserId: advertiser.id, kind: 'refund', cashCents: -cashDelta, creditCents: -creditDelta, topupId: topup.id,
        note: cashDelta >= 0 ? `Card payment returned (${topup.reference})` : `Card dispute won, payment restored (${topup.reference})`,
      });
      const balance = await balanceOf(tx, advertiser.id);
      return { topup, advertiserName: advertiser.name, cashDelta, creditDelta, reversed, cashBalance: balance.cashCents };
    });
    if (!moved) return;
    logger.warn({ eventId: event.id, eventType: event.type, topupId: moved.topup.id, cashDelta: moved.cashDelta, creditDelta: moved.creditDelta }, 'Ads top-up reversed');
    adsEmails.staffTopupReversed({
      topupId: moved.topup.id, advertiserName: moved.advertiserName, reference: moved.topup.reference,
      cashCents: -moved.cashDelta, creditCents: -moved.creditDelta, totalReversedCents: moved.reversed, cashBalanceCents: moved.cashBalance,
    });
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
      // Credit past its end date is taken back first: it cannot pay for a proposal.
      await sweepExpiredCredit(tx, advertiser.id, adsToday());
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
