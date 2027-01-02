import express from 'express';
import type Stripe from 'stripe';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { storeService } from './store.service.js';
import { realMoneyService } from './real-money.service.js';
import { adsBilling, ADS_TOPUP_KIND } from '../ads/ads.billing.js';

function getSignatureHeader(header: string | string[] | undefined): string | null {
  if (typeof header === 'string') return header;
  if (Array.isArray(header) && header.length > 0) return header[0];
  return null;
}

const idOf = (value: string | { id: string } | null | undefined): string | null =>
  typeof value === 'string' ? value : value?.id ?? null;

/** The payment a refund or dispute event is about, for the event types the store reconciles; null for anything else. */
function reversalPaymentIntent(event: Stripe.Event): string | null {
  if (event.type === 'charge.refunded') return idOf((event.data.object as Stripe.Charge).payment_intent);
  if (event.type === 'refund.created' || event.type === 'refund.updated' || event.type === 'refund.failed' || event.type === 'charge.refund.updated') {
    return idOf((event.data.object as Stripe.Refund).payment_intent);
  }
  if (event.type.startsWith('charge.dispute.')) return idOf((event.data.object as Stripe.Dispute).payment_intent);
  return null;
}

export function createStoreWebhookRouter(stripeClient: Stripe) {
  const router = express.Router();

  router.post(
    '/api/v1/store/webhook',
    express.raw({ type: 'application/json' }),
    async (req, res) => {
      const signature = getSignatureHeader(req.headers['stripe-signature']);
      if (!signature) {
        await storeService.logWebhookSignatureInvalid({ message: 'Missing stripe-signature header' });
        res.status(400).send('Missing Stripe signature');
        return;
      }

      let event: Stripe.Event;
      try {
        event = stripeClient.webhooks.constructEvent(
          req.body,
          signature,
          config.STRIPE_WEBHOOK_SECRET!
        );
      } catch (error) {
        await storeService.logWebhookSignatureInvalid({
          message: error instanceof Error ? error.message : 'Webhook signature verification failed',
        });
        res.status(400).send('Invalid Stripe signature');
        return;
      }

      if (event.livemode !== (config.NODE_ENV === 'prod')) {
        logger.warn({ eventId: event.id, eventType: event.type, livemode: event.livemode }, 'Rejected Stripe webhook for another mode');
        res.status(400).send('Unexpected Stripe mode');
        return;
      }

      const checkoutId = event.type.startsWith('checkout.session.')
        ? (event.data.object as Stripe.Checkout.Session).id
        : null;

      await storeService.logWebhookReceived({
        stripeCheckoutId: checkoutId,
        eventId: event.id,
        eventType: event.type,
      });

      // QuizBall Ads top-ups share this endpoint (and its log above). A Checkout session marked kind=ads_topup, and a
      // refund or dispute on a payment that is an ads top-up, belong to the ads module and never reach the
      // player-purchase code below; every other event is handled exactly as before.
      try {
        if (checkoutId && (event.data.object as Stripe.Checkout.Session).metadata?.kind === ADS_TOPUP_KIND) {
          await adsBilling.handleStripeEvent(event, event.data.object as Stripe.Checkout.Session, stripeClient);
          res.status(200).json({ received: true });
          return;
        }
        const reversedPayment = reversalPaymentIntent(event);
        const topupId = reversedPayment ? await adsBilling.topupOfPayment(reversedPayment, stripeClient) : null;
        if (reversedPayment && topupId) {
          await adsBilling.handleStripeReversal(event, topupId, reversedPayment, stripeClient);
          res.status(200).json({ received: true });
          return;
        }
      } catch (error) {
        logger.error({ err: error, eventId: event.id, eventType: event.type, checkoutId }, 'Ads top-up webhook processing failed');
        res.status(500).json({ code: 'WEBHOOK_PROCESSING_FAILED' });
        return;
      }

      try {
        // Premium subscriptions were removed; a leftover sandbox subscription's checkout is acknowledged, never fulfilled.
        if (event.data.object.object === 'checkout.session' && event.data.object.mode === 'subscription') {
          res.status(200).json({ received: true });
          return;
        }
        switch (event.type) {
          case 'checkout.session.completed':
          case 'checkout.session.async_payment_succeeded': {
            const session = event.data.object as Stripe.Checkout.Session;
            // Reduced tier: the session only authorized the card; captured here, or voided when it may not pay this price.
            if (session.metadata?.tier === 'reduced') {
              const captured = await realMoneyService.settleReducedTier(event, session);
              if (captured) await storeService.fulfillCheckout(session.id, captured.paymentIntentId, { id: event.id, type: event.type, session, captured });
              break;
            }
            // A delayed payment method completes the session unpaid; it is fulfilled on async_payment_succeeded.
            if (session.payment_status === 'unpaid') break;
            // Season 3: what Stripe actually received is read before the fulfilment transaction (never inside it).
            const received = session.metadata?.quoteHash ? await realMoneyService.paymentReceived(session) : null;
            await storeService.fulfillCheckout(session.id, idOf(session.payment_intent), { id: event.id, type: event.type, session, received });
            break;
          }
          case 'checkout.session.expired':
          case 'checkout.session.async_payment_failed': {
            const session = event.data.object as Stripe.Checkout.Session;
            await realMoneyService.closeUnpaidCheckout(event, session);
            break;
          }
          case 'charge.refunded': {
            const charge = event.data.object as Stripe.Charge;
            const paymentIntentId = idOf(charge.payment_intent);
            // A voided authorization (reduced tier) was never captured or paid.
            if (!paymentIntentId || charge.captured === false) break;
            await realMoneyService.reconcileReversals(event, paymentIntentId);
            break;
          }
          // Each refund or dispute event only says "look again": the reconciler reads every refund and dispute of the
          // payment from Stripe now, so order, repeats and a refund that fails later all end in Stripe's current state.
          case 'refund.created':
          case 'refund.updated':
          case 'refund.failed':
          case 'charge.refund.updated': {
            const paymentIntentId = idOf((event.data.object as Stripe.Refund).payment_intent);
            if (paymentIntentId) await realMoneyService.reconcileReversals(event, paymentIntentId);
            break;
          }
          case 'charge.dispute.created':
          case 'charge.dispute.updated':
          case 'charge.dispute.closed':
          case 'charge.dispute.funds_withdrawn':
          case 'charge.dispute.funds_reinstated': {
            const paymentIntentId = idOf((event.data.object as Stripe.Dispute).payment_intent);
            if (paymentIntentId) await realMoneyService.reconcileReversals(event, paymentIntentId);
            break;
          }
          default:
            break;
        }
      } catch (error) {
        logger.error({ err: error, eventId: event.id, eventType: event.type, checkoutId }, 'Store webhook processing failed');
        res.status(500).json({ code: 'WEBHOOK_PROCESSING_FAILED' });
        return;
      }

      res.status(200).json({ received: true });
    }
  );

  return router;
}
