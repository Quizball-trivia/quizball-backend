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
import {
  balanceOf, extendCredit, grantCredit, lockAdvertiser, RETURNED_CREDIT_GRACE_DAYS, sweepExpiredCredit, walletOf, writeLedger,
} from './ads.money.js';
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

/** Reads of one payment that lost the race to a newer one are made again this often before Stripe is asked to retry. */
const MAX_REVERSAL_READS = 5;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The parts of Stripe a top-up is reconciled with. */
export type PaymentClient = {
  paymentIntents: { retrieve(id: string): Promise<{ metadata?: Record<string, string> | null }> };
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

/** What the card got back in total, as Stripe has it now: refunds, plus disputes that took the money. */
async function readReversedCents(paymentIntentId: string, client: PaymentClient): Promise<number> {
  const [charges, disputes] = await Promise.all([
    client.charges.list({ payment_intent: paymentIntentId, limit: 20 }),
    client.disputes.list({ payment_intent: paymentIntentId, limit: 20 }),
  ]);
  const refunded = charges.data.filter((c) => c.status === 'succeeded').reduce((n, c) => n + c.amount_refunded, 0);
  const disputed = disputes.data.filter((d) => DISPUTE_WITHDRAWN.has(d.status)).reduce((n, d) => n + d.amount, 0);
  return Math.max(0, refunded + disputed);
}

/**
 * Move the ledger of a credited top-up to "this much was returned", with one `refund` row for the difference.
 * The caller holds the top-up row lock. Null when there is nothing to move.
 */
async function reverseTopupInTx(tx: Db, topup: TopupRow, reversedCents: number, today: string) {
  const advertiser = await lockAdvertiser(tx, topup.advertiser_id);
  const reversed = Math.min(topup.amount_cents, reversedCents);
  const [done] = await tx<Array<{ cash: number; credit: number }>>`
    SELECT coalesce(-sum(cash_cents), 0)::float8 AS cash, coalesce(-sum(credit_cents), 0)::float8 AS credit
      FROM ads.ledger WHERE topup_id = ${topup.id} AND kind = 'refund'`;
  const [match] = await tx<Array<{ cents: number }>>`
    SELECT coalesce(sum(credit_cents), 0)::float8 AS cents FROM ads.ledger WHERE topup_id = ${topup.id} AND kind = 'match_credit'`;
  const cashDelta = reversed - done.cash;
  const matchOwed = (returnedCents: number) => Math.round((match.cents * returnedCents) / topup.amount_cents);
  let creditDelta = matchOwed(reversed) - done.credit;
  // Only the part this return adds is taken from the balance. What an earlier one could not take was held by a campaign
  // and is collected when that gives it back (`releaseHold`): the balance may hold credit given since then, and a
  // repeated Stripe event must not take that.
  if (creditDelta > 0) creditDelta = Math.max(0, Math.min(creditDelta, matchOwed(reversed) - matchOwed(done.cash)));
  // Credit past its end date goes first: it can neither pay for the reversal nor come back to life with a restored part.
  if (creditDelta !== 0) await sweepExpiredCredit(tx, advertiser.id, today);
  if (creditDelta > 0) creditDelta = Math.min(creditDelta, Math.max(0, (await balanceOf(tx, advertiser.id)).creditCents));
  if (cashDelta === 0 && creditDelta === 0) return null;
  await writeLedger(tx, {
    advertiserId: advertiser.id, kind: 'refund', cashCents: -cashDelta, creditCents: -creditDelta, topupId: topup.id,
    note: cashDelta >= 0 ? `Card payment returned (${topup.reference})` : `Card dispute won, payment restored (${topup.reference})`,
  });
  // Restored credit keeps the end date it had; when that has passed or was cleared it gets the short grace, never no end.
  if (creditDelta < 0 && (!advertiser.credit_expires_on || advertiser.credit_expires_on < today)) {
    await extendCredit(tx, advertiser.id, today, RETURNED_CREDIT_GRACE_DAYS);
  }
  const balance = await balanceOf(tx, advertiser.id);
  return { topup, advertiserName: advertiser.name, cashDelta, creditDelta, reversed, cashBalance: balance.cashCents };
}

/**
 * Bring a card top-up in line with Stripe: credit it when its Checkout session was paid (`paidSessionId`), and take back
 * what the card got back, both in one transaction, so a payment refunded before we heard of it is never spendable.
 *
 * Stripe is read outside the transaction, so a slow read may arrive after a newer one. Every applied read raises the
 * top-up's `reversal_version`; a read that began at an older version is thrown away and made again. A refund that
 * arrives before the top-up is credited raises it too, so a credit being worked out at that moment looks again.
 */
async function syncTopup(
  event: Pick<Stripe.Event, 'id' | 'type'>, topupId: string, paymentIntentId: string, client: PaymentClient,
  now: Date, paidSessionId: string | null,
): Promise<void> {
  const today = adsToday(now);
  for (let read = 0; read < MAX_REVERSAL_READS; read += 1) {
    const [before] = await sql<Array<{ version: number }>>`SELECT reversal_version AS version FROM ads.topups WHERE id = ${topupId}`;
    if (!before) {
      logger.error({ eventId: event.id, eventType: event.type, topupId, paymentIntentId }, 'Ads top-up known to Stripe but unknown here');
      return;
    }
    const reversedCents = await readReversedCents(paymentIntentId, client);
    const result = await inTx(async (tx) => {
      const [locked] = await tx<Array<TopupRow & { version: number; payment_intent: string | null }>>`
        SELECT ${topupColumns(tx)}, t.reversal_version AS version, t.stripe_payment_intent_id AS payment_intent
          FROM ads.topups t WHERE t.id = ${topupId} FOR UPDATE`;
      if (!locked || locked.version !== before.version) return 'stale' as const;
      if (locked.payment_intent && locked.payment_intent !== paymentIntentId) return 'other_payment' as const;
      await tx`
        UPDATE ads.topups SET reversal_version = reversal_version + 1, stripe_payment_intent_id = ${paymentIntentId} WHERE id = ${topupId}`;
      const settled = paidSessionId === null ? null : await settleTopupInTx(tx, topupId, {
        allowCancelled: true, paidBy: null, note: 'Card payment', stripeSessionId: paidSessionId, stripePaymentIntentId: paymentIntentId, now,
      });
      const topup = settled?.topup ?? locked;
      // Not credited yet: nothing to take back. Its Checkout event reads the refund when it credits the payment.
      const moved = topup.status === 'paid' ? await reverseTopupInTx(tx, topup, reversedCents, today) : null;
      return { settled, moved };
    });
    if (result === 'stale') continue;
    if (result === 'other_payment') {
      logger.error({ eventId: event.id, eventType: event.type, topupId, paymentIntentId }, 'Ads top-up is already linked to another payment; ignored');
      return;
    }
    if (result.settled?.credited) logger.info({ topupId, matchCents: result.settled.matchCents }, 'Ads top-up credited from Stripe');
    const { moved } = result;
    if (moved) {
      logger.warn({ eventId: event.id, eventType: event.type, topupId, cashDelta: moved.cashDelta, creditDelta: moved.creditDelta }, 'Ads top-up reversed');
      adsEmails.staffTopupReversed({
        topupId, advertiserName: moved.advertiserName, reference: moved.topup.reference,
        cashCents: -moved.cashDelta, creditCents: -moved.creditDelta, totalReversedCents: moved.reversed, cashBalanceCents: moved.cashBalance,
      });
    }
    return;
  }
  throw new ConflictError('The payment kept changing while it was read; retry');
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
  async handleStripeEvent(event: Pick<Stripe.Event, 'id' | 'type'>, session: Stripe.Checkout.Session, client: PaymentClient, now: Date = new Date()): Promise<void> {
    const topupId = session.metadata?.topupId;
    if (!topupId || !UUID.test(topupId)) {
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
      const paymentIntentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
      // A paid session always has a payment. Without one a later refund could never be matched to this top-up.
      if (!paymentIntentId) throw new ExternalServiceError('Paid Checkout session without a payment');
      // Also on a repeat of the event: a refund may have arrived in between.
      await syncTopup(event, topupId, paymentIntentId, client, now, session.id);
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

  /**
   * The top-up a Stripe payment belongs to, or null when it is not an ads payment. A refund can arrive before the
   * payment is linked here (that happens when the top-up is credited), so an unknown payment is looked up by the
   * metadata Checkout put on it. Throws when it cannot tell: the event is then retried, never filed as somebody else's.
   */
  async topupOfPayment(paymentIntentId: string, client: PaymentClient): Promise<string | null> {
    const [linked] = await sql<Array<{ id: string }>>`SELECT id FROM ads.topups WHERE stripe_payment_intent_id = ${paymentIntentId}`;
    if (linked) return linked.id;
    const { metadata } = await client.paymentIntents.retrieve(paymentIntentId);
    return metadata?.kind === ADS_TOPUP_KIND && UUID.test(metadata.topupId ?? '') ? metadata.topupId : null;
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
  async handleStripeReversal(event: Pick<Stripe.Event, 'id' | 'type'>, topupId: string, paymentIntentId: string, client: PaymentClient, now: Date = new Date()): Promise<void> {
    await syncTopup(event, topupId, paymentIntentId, client, now, null);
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
