import type Stripe from 'stripe';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { realMoneyRepo, type RealMoneyPurchaseRow } from './real-money.repo.js';
import { realMoneyService, UNATTACHED_HOLD_MS, type ReversalSnapshot } from './real-money.service.js';
import { storeService } from './store.service.js';
import { stripe as defaultStripe } from './stripe.js';

/**
 * Season 3 checkouts whose webhook never arrived (or kept failing): every few minutes, pending purchases older than a
 * few minutes are looked up in Stripe and resolved by the same paths the webhook uses (fulfilment, the reduced-tier
 * capture or void, closing an expired session), so a paid checkout is never left ungranted and a once-only claim is
 * never held by a dead checkout. Each run claims its rows (reconcile_checked_at), so replicas split the work and a row
 * is looked at again only after RETRY_MS. Everything it calls is idempotent; Stripe is never called inside a
 * transaction. Also retries the refund of a duplicate once-only charge.
 */

type SessionsClient = Pick<Stripe, 'checkout'>;
let client: SessionsClient | null = defaultStripe;
export function setReconcileStripeClientForTests(next: SessionsClient | null): void {
  client = next;
}

const EVERY_MS = 5 * 60_000;
const OLDER_THAN_MS = 10 * 60_000;
const RETRY_MS = 15 * 60_000;
const BATCH = 25;

export type ReconcileOutcome = 'fulfilled' | 'voided' | 'closed' | 'open' | 'released' | 'kept' | 'error';

/** Synthetic event ids: deduplicated like Stripe's, never equal to one. */
const eventFor = (sessionId: string, what: string) => ({ id: `reconcile_${what}_${sessionId}`, type: `reconcile.${what}` });

async function reconcileOne(purchase: RealMoneyPurchaseRow): Promise<ReconcileOutcome> {
  if (!purchase.stripe_checkout_id) {
    // No session id: its create response was lost or attaching it failed, and the URL was never handed out, so no one
    // can pay it. Once that session would have expired, the purchase fails and lets go of a once-only claim.
    if (Date.now() - new Date(purchase.created_at).getTime() < UNATTACHED_HOLD_MS) return 'kept';
    await sql.begin(async (tx) => {
      if (await realMoneyRepo.markFailedInTx(tx, purchase.id)) await realMoneyRepo.releaseChestClaimInTx(tx, purchase.id);
    });
    return 'released';
  }
  if (!client) return 'kept';
  const session = await client.checkout.sessions.retrieve(purchase.stripe_checkout_id);
  if (session.status === 'expired') {
    await realMoneyService.closeUnpaidCheckout(eventFor(session.id, 'expired'), session);
    return 'closed';
  }
  if (session.status !== 'complete') return 'open';
  const paymentIntentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null;
  const event = eventFor(session.id, 'completed');
  if (session.metadata?.tier === 'reduced') {
    const captured = await realMoneyService.settleReducedTier(event, session);
    if (!captured) return 'voided';
    // Read before fulfilling: if Stripe can't be read, nothing is granted and the row stays pending (retried).
    const reversals = await realMoneyService.readReversals(captured.paymentIntentId);
    if (reversals.refundedCents + reversals.disputedCents > 0) await realMoneyRepo.markReversalDue(purchase.id);
    await storeService.fulfillCheckout(session.id, captured.paymentIntentId, { ...event, session, captured });
    await applyLateReversals(session.id, captured.paymentIntentId, purchase.id, reversals);
    return 'fulfilled';
  }
  if (session.payment_status !== 'paid' || !paymentIntentId) return 'open';
  const received = await realMoneyService.paymentReceived(session);
  const reversals = await realMoneyService.readReversals(paymentIntentId);
  if (reversals.refundedCents + reversals.disputedCents > 0) await realMoneyRepo.markReversalDue(purchase.id);
  await storeService.fulfillCheckout(session.id, paymentIntentId, { ...event, session, received });
  await applyLateReversals(session.id, paymentIntentId, purchase.id, reversals);
  return 'fulfilled';
}

/**
 * Fulfilled this late, its refund or dispute events may have stopped being retried long ago: what Stripe showed just
 * before the grant is applied right after it, with no Stripe call in between (a no-op when nothing was reversed).
 */
async function applyLateReversals(sessionId: string, paymentIntentId: string, purchaseId: string, reversals: ReversalSnapshot): Promise<void> {
  if (reversals.receivedCents <= 0) return;
  await realMoneyService.applyReversalSnapshot(eventFor(sessionId, 'reversals'), paymentIntentId, purchaseId, reversals);
}

/** One pass. Returns what happened to each purchase looked at (by id). */
export async function reconcileStalePurchases(options: { olderThanMs?: number; retryAfterMs?: number; limit?: number } = {}): Promise<Map<string, ReconcileOutcome>> {
  const outcomes = new Map<string, ReconcileOutcome>();
  const rows = await sql.begin((tx) => realMoneyRepo.claimStalePendingInTx(tx, options.olderThanMs ?? OLDER_THAN_MS, options.retryAfterMs ?? RETRY_MS, options.limit ?? BATCH));
  for (const row of rows) {
    try {
      outcomes.set(row.id, await reconcileOne(row));
    } catch (error) {
      outcomes.set(row.id, 'error');
      logger.warn({ err: error, purchaseId: row.id }, 'Stale real-money purchase not reconciled; retried later');
    }
  }
  const due = await sql.begin((tx) => realMoneyRepo.claimReversalDueInTx(tx, options.retryAfterMs ?? RETRY_MS, options.limit ?? BATCH));
  for (const row of due) {
    if (!row.stripe_payment_intent) continue;
    await realMoneyService.reconcileReversals({ id: `reversal_due_${row.id}_${Date.now()}`, type: 'reconcile.reversal_due' }, row.stripe_payment_intent)
      .catch((error: unknown) => logger.warn({ err: error, purchaseId: row.id }, 'Reversal due retried later'));
  }
  const unsettled = await sql.begin((tx) => realMoneyRepo.claimRedundantPendingInTx(tx, options.retryAfterMs ?? RETRY_MS, options.limit ?? BATCH));
  for (const { id } of unsettled) {
    await realMoneyService.settleRedundantPurchases(id).catch((error: unknown) => logger.warn({ err: error, purchaseId: id }, 'Redundant purchases retried later'));
  }
  const owed = await sql.begin((tx) => realMoneyRepo.claimOwedRefundsInTx(tx, options.retryAfterMs ?? RETRY_MS, options.limit ?? BATCH));
  for (const { id } of owed) {
    await realMoneyService.refundOwed(id).catch((error: unknown) => logger.warn({ err: error, purchaseId: id }, 'Owed refund retried later'));
  }
  return outcomes;
}

let timer: ReturnType<typeof setInterval> | null = null;
let running: Promise<unknown> | null = null;

const tick = () => {
  // Runs whatever the flags say: a checkout opened before the switches went off still has to be resolved. With none
  // open, a run is two index-only reads (partial indexes 20261202140001/140002).
  if (running || !client) return;
  running = reconcileStalePurchases()
    .then((outcomes) => {
      const acted = [...outcomes.values()].filter((outcome) => outcome !== 'open' && outcome !== 'kept').length;
      if (acted > 0) logger.info({ outcomes: Object.fromEntries(outcomes) }, 'Stale real-money purchases reconciled');
    })
    .catch((error: unknown) => logger.warn({ err: error }, 'Real-money reconciliation failed'))
    .finally(() => { running = null; });
};

export function startRealMoneyReconciler(): void {
  if (timer || !client) return;
  setTimeout(tick, 30_000).unref();
  timer = setInterval(tick, EVERY_MS);
  timer.unref();
}

export async function stopRealMoneyReconciler(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  if (running) await running;
}
