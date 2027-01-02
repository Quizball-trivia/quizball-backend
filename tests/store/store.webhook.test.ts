import 'express-async-errors';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import request from 'supertest';
import express from 'express';
import type Stripe from 'stripe';
import { logger } from '../../src/core/logger.js';
import { createStoreWebhookRouter } from '../../src/modules/store/store.webhook.js';
import { storeService } from '../../src/modules/store/store.service.js';
import '../setup.js';

vi.mock('../../src/modules/store/store.service.js', () => ({
  storeService: {
    listProducts: vi.fn(),
    createCheckoutSession: vi.fn(),
    getWallet: vi.fn(),
    getInventory: vi.fn(),
    applyManualAdjustment: vi.fn(),
    listTransactions: vi.fn(),
    logWebhookReceived: vi.fn(),
    logWebhookSignatureInvalid: vi.fn(),
    fulfillCheckout: vi.fn(),
  },
}));

vi.mock('../../src/modules/store/real-money.service.js', () => ({
  realMoneyService: {
    settleReducedTier: vi.fn(),
    closeUnpaidCheckout: vi.fn(),
    reconcileReversals: vi.fn(),
    paymentReceived: vi.fn(),
  },
}));

import { realMoneyService } from '../../src/modules/store/real-money.service.js';

function createTestApp(stripeClient: Stripe) {
  const app = express();
  app.use(createStoreWebhookRouter(stripeClient));
  return app;
}

describe('Store Webhook', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects signed live events in a test environment before fulfillment', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const client = { webhooks: { constructEvent: () => ({ id: 'evt_mode', livemode: true, type: 'checkout.session.completed' }) } };
    await request(createTestApp(client as unknown as Stripe))
      .post('/api/v1/store/webhook').set('stripe-signature', 'signed').send({}).expect(400);
    expect(storeService.fulfillCheckout).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      { eventId: 'evt_mode', eventType: 'checkout.session.completed', livemode: true },
      'Rejected Stripe webhook for another mode'
    );
    warn.mockRestore();
  });

  it('returns 400 when signature is missing', async () => {
    const stripeClient = {
      webhooks: { constructEvent: vi.fn() },
    } as unknown as Stripe;

    const app = createTestApp(stripeClient);

    const response = await request(app)
      .post('/api/v1/store/webhook')
      .set('Content-Type', 'application/json')
      .send({ type: 'checkout.session.completed' });

    expect(response.status).toBe(400);
    expect(storeService.logWebhookSignatureInvalid).toHaveBeenCalledTimes(1);
  });

  it('returns 200 and fulfills checkout session.completed', async () => {
    const constructEvent = vi.fn(() => ({
      livemode: false,
      id: 'evt_123',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_123',
          payment_intent: 'pi_123',
        },
      },
    }));

    const stripeClient = {
      webhooks: { constructEvent },
    } as unknown as Stripe;

    (storeService.fulfillCheckout as Mock).mockResolvedValue(undefined);

    const app = createTestApp(stripeClient);

    const response = await request(app)
      .post('/api/v1/store/webhook')
      .set('Stripe-Signature', 'test-signature')
      .set('Content-Type', 'application/json')
      .send({ id: 'evt_123' });

    expect(response.status).toBe(200);
    expect(storeService.logWebhookReceived).toHaveBeenCalledTimes(1);
    expect(storeService.fulfillCheckout).toHaveBeenCalledWith('cs_test_123', 'pi_123', expect.objectContaining({ id: 'evt_123', type: 'checkout.session.completed' }));
  });

  it('returns 500 when fulfillment fails', async () => {
    const stripeClient = {
      webhooks: {
        constructEvent: vi.fn(() => ({
          livemode: false,
          id: 'evt_456',
          type: 'checkout.session.completed',
          data: { object: { id: 'cs_test_fail', payment_intent: 'pi_fail' } },
        })),
      },
    } as unknown as Stripe;

    (storeService.fulfillCheckout as Mock).mockRejectedValue(new Error('boom'));

    const app = createTestApp(stripeClient);

    const response = await request(app)
      .post('/api/v1/store/webhook')
      .set('Stripe-Signature', 'test-signature')
      .set('Content-Type', 'application/json')
      .send({ id: 'evt_456' });

    expect(response.status).toBe(500);
  });

  describe('Season 3 events', () => {
    const send = async (event: object, extra: Record<string, unknown> = {}) => {
      const app = createTestApp({ webhooks: { constructEvent: vi.fn(() => ({ livemode: false, ...event })) }, ...extra } as unknown as Stripe);
      return request(app).post('/api/v1/store/webhook').set('Stripe-Signature', 'sig').set('Content-Type', 'application/json').send({});
    };

    it('does not fulfil a completed session that is still unpaid (delayed payment method)', async () => {
      const response = await send({ id: 'evt_u', type: 'checkout.session.completed', data: { object: { id: 'cs_u', payment_intent: 'pi_u', payment_status: 'unpaid' } } });
      expect(response.status).toBe(200);
      expect(storeService.fulfillCheckout).not.toHaveBeenCalled();
    });

    it('reduced tier: settles the authorization first and fulfils only what was captured', async () => {
      const session = { id: 'cs_r', payment_intent: 'pi_r', payment_status: 'unpaid', status: 'complete', metadata: { tier: 'reduced', purchaseId: 'p' } };
      (storeService.fulfillCheckout as Mock).mockResolvedValue(undefined);
      (realMoneyService.settleReducedTier as Mock).mockResolvedValueOnce({ paymentIntentId: 'pi_r', cardCountry: 'GE' });
      expect((await send({ id: 'evt_r', type: 'checkout.session.completed', data: { object: session } })).status).toBe(200);
      expect(storeService.fulfillCheckout).toHaveBeenCalledWith('cs_r', 'pi_r', expect.objectContaining({ id: 'evt_r', captured: { paymentIntentId: 'pi_r', cardCountry: 'GE' } }));
      (realMoneyService.settleReducedTier as Mock).mockResolvedValueOnce(null);
      await send({ id: 'evt_v', type: 'checkout.session.completed', data: { object: { ...session, id: 'cs_v' } } });
      expect(storeService.fulfillCheckout).toHaveBeenCalledTimes(1);
      (realMoneyService.settleReducedTier as Mock).mockRejectedValueOnce(new Error('stripe down'));
      expect((await send({ id: 'evt_x', type: 'checkout.session.completed', data: { object: session } })).status).toBe(500);
    });

    it('a released (never captured) authorization is not a refund', async () => {
      await send({ id: 'evt_rel', type: 'charge.refunded', data: { object: { payment_intent: 'pi_v', amount: 99, amount_refunded: 99, refunded: true, captured: false } } });
      expect(realMoneyService.reconcileReversals).not.toHaveBeenCalled();
    });

    it('Season 3 sessions: reads what Stripe received before fulfilling; legacy sessions do not', async () => {
      (realMoneyService.paymentReceived as Mock).mockResolvedValueOnce({ paymentIntentId: 'pi_s', status: 'succeeded', amountReceived: 499, currency: 'usd' });
      await send({ id: 'evt_s', type: 'checkout.session.completed', data: { object: { id: 'cs_s', payment_intent: 'pi_s', payment_status: 'paid', metadata: { quoteHash: 'h', purchaseId: 'p' } } } });
      expect(storeService.fulfillCheckout).toHaveBeenCalledWith('cs_s', 'pi_s', expect.objectContaining({ received: expect.objectContaining({ amountReceived: 499 }) }));
      await send({ id: 'evt_l', type: 'checkout.session.completed', data: { object: { id: 'cs_l', payment_intent: 'pi_l', payment_status: 'paid' } } });
      expect(realMoneyService.paymentReceived).toHaveBeenCalledTimes(1);
      expect(storeService.fulfillCheckout).toHaveBeenLastCalledWith('cs_l', 'pi_l', expect.objectContaining({ received: null }));
    });

    it('fulfils on async_payment_succeeded and closes expired / failed sessions', async () => {
      await send({ id: 'evt_a', type: 'checkout.session.async_payment_succeeded', data: { object: { id: 'cs_a', payment_intent: 'pi_a', payment_status: 'paid' } } });
      expect(storeService.fulfillCheckout).toHaveBeenCalledWith('cs_a', 'pi_a', expect.objectContaining({ id: 'evt_a' }));
      await send({ id: 'evt_e', type: 'checkout.session.expired', data: { object: { id: 'cs_e' } } });
      await send({ id: 'evt_f', type: 'checkout.session.async_payment_failed', data: { object: { id: 'cs_f' } } });
      expect(realMoneyService.closeUnpaidCheckout).toHaveBeenCalledWith(expect.objectContaining({ id: 'evt_e' }), expect.objectContaining({ id: 'cs_e' }));
      expect(realMoneyService.closeUnpaidCheckout).toHaveBeenCalledWith(expect.objectContaining({ id: 'evt_f' }), expect.objectContaining({ id: 'cs_f' }));
    });

    it('#4 every refund and dispute event, whatever its snapshot says, makes the payment be reconciled from Stripe', async () => {
      const events: Array<[string, Record<string, unknown>]> = [
        ['charge.refunded', { payment_intent: 'pi_1', amount: 999, amount_refunded: 500, refunded: false }],
        ['refund.created', { id: 're_1', payment_intent: 'pi_1', status: 'pending' }],
        ['refund.updated', { id: 're_1', payment_intent: 'pi_1', status: 'succeeded' }],
        ['refund.failed', { id: 're_1', payment_intent: 'pi_1', status: 'failed' }],
        ['charge.refund.updated', { id: 're_1', payment_intent: 'pi_1', status: 'failed' }],
        ['charge.dispute.created', { id: 'dp_1', payment_intent: 'pi_1', status: 'needs_response' }],
        ['charge.dispute.updated', { id: 'dp_1', payment_intent: 'pi_1', status: 'under_review' }],
        ['charge.dispute.closed', { id: 'dp_1', payment_intent: 'pi_1', status: 'won' }],
        ['charge.dispute.funds_withdrawn', { id: 'dp_1', payment_intent: 'pi_1', status: 'needs_response' }],
        ['charge.dispute.funds_reinstated', { id: 'dp_1', payment_intent: 'pi_1', status: 'won' }],
      ];
      for (const [type, object] of events) {
        expect((await send({ id: `evt_${type}`, type, data: { object } })).status).toBe(200);
        expect(realMoneyService.reconcileReversals).toHaveBeenLastCalledWith(expect.objectContaining({ id: `evt_${type}`, type }), 'pi_1');
      }
      expect(realMoneyService.reconcileReversals).toHaveBeenCalledTimes(events.length);
    });

    it('answers 500 so Stripe retries when a reversal cannot be applied yet', async () => {
      (realMoneyService.reconcileReversals as Mock).mockRejectedValueOnce(new Error('not fulfilled yet'));
      const response = await send({ id: 'evt_x', type: 'charge.refunded', data: { object: { payment_intent: 'pi_x', amount: 99, amount_refunded: 99, refunded: true } } });
      expect(response.status).toBe(500);
    });
  });
});

vi.mock('../../src/modules/ads/ads.billing.js', () => ({
  ADS_TOPUP_KIND: 'ads_topup',
  adsBilling: { handleStripeEvent: vi.fn(), topupOfPayment: vi.fn(async () => null), handleStripeReversal: vi.fn() },
}));

describe('Store Webhook: QuizBall Ads top-ups share the endpoint', () => {
  const adsSession = { id: 'cs_ads_1', object: 'checkout.session', mode: 'payment', payment_status: 'paid', metadata: { kind: 'ads_topup', topupId: 't1' } };
  const send = (event: object) => {
    const client = { webhooks: { constructEvent: vi.fn(() => ({ livemode: false, ...event })) } } as unknown as Stripe;
    return request(createTestApp(client)).post('/api/v1/store/webhook').set('stripe-signature', 'sig').set('Content-Type', 'application/json').send('{}');
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('routes a session marked kind=ads_topup to the ads module and never to player fulfilment', async () => {
    const { adsBilling } = await import('../../src/modules/ads/ads.billing.js');
    for (const type of ['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.expired', 'checkout.session.async_payment_failed']) {
      const response = await send({ id: `evt_${type}`, type, data: { object: adsSession } });
      expect([response.status, response.body]).toEqual([200, { received: true }]);
    }
    expect(adsBilling.handleStripeEvent).toHaveBeenCalledTimes(4);
    expect(adsBilling.handleStripeEvent).toHaveBeenCalledWith(expect.objectContaining({ id: 'evt_checkout.session.completed' }), adsSession, expect.anything());
    expect(storeService.fulfillCheckout).not.toHaveBeenCalled();
    // Logged like every other event on this endpoint.
    expect(storeService.logWebhookReceived).toHaveBeenCalledTimes(4);
    expect(storeService.logWebhookReceived).toHaveBeenCalledWith({ stripeCheckoutId: 'cs_ads_1', eventId: 'evt_checkout.session.completed', eventType: 'checkout.session.completed' });
    expect(realMoneyService.closeUnpaidCheckout).not.toHaveBeenCalled();
    expect(realMoneyService.settleReducedTier).not.toHaveBeenCalled();
  });

  it('asks Stripe to retry when the ads module fails', async () => {
    const { adsBilling } = await import('../../src/modules/ads/ads.billing.js');
    (adsBilling.handleStripeEvent as Mock).mockRejectedValueOnce(new Error('db down'));
    const response = await send({ id: 'evt_fail', type: 'checkout.session.completed', data: { object: adsSession } });
    expect([response.status, response.body]).toEqual([500, { code: 'WEBHOOK_PROCESSING_FAILED' }]);
    expect(storeService.fulfillCheckout).not.toHaveBeenCalled();
  });

  it('leaves every player purchase on its old path, whatever else its metadata says', async () => {
    const { adsBilling } = await import('../../src/modules/ads/ads.billing.js');
    const player = { id: 'cs_player_1', object: 'checkout.session', mode: 'payment', payment_status: 'paid', payment_intent: 'pi_1', metadata: { purchaseId: 'p1', kind: 'coins' } };
    expect((await send({ id: 'evt_player', type: 'checkout.session.completed', data: { object: player } })).status).toBe(200);
    expect((await send({ id: 'evt_player_2', type: 'checkout.session.completed', data: { object: { ...player, metadata: null } } })).status).toBe(200);
    // A refund carries no Checkout session: never the ads branch, even with ads-looking metadata.
    expect((await send({ id: 'evt_refund', type: 'charge.refunded', data: { object: { object: 'charge', payment_intent: 'pi_1', captured: true, metadata: { kind: 'ads_topup' } } } })).status).toBe(200);
    expect(adsBilling.handleStripeEvent).not.toHaveBeenCalled();
    expect(adsBilling.handleStripeReversal).not.toHaveBeenCalled();
    expect(storeService.fulfillCheckout).toHaveBeenCalledTimes(2);
    expect(storeService.logWebhookReceived).toHaveBeenCalledTimes(3);
    expect(realMoneyService.reconcileReversals).toHaveBeenCalledTimes(1);
    // The refund's payment was looked up, found not to be an ads top-up, and reconciled as a player purchase.
    expect(adsBilling.topupOfPayment).toHaveBeenCalledTimes(1);
    expect(adsBilling.topupOfPayment).toHaveBeenCalledWith('pi_1', expect.anything());
  });

  const reversals: Array<[string, object]> = [
    ['charge.refunded', { object: 'charge', payment_intent: 'pi_ads', captured: true }],
    ['refund.created', { object: 'refund', payment_intent: 'pi_ads' }],
    ['refund.updated', { object: 'refund', payment_intent: { id: 'pi_ads' } }],
    ['refund.failed', { object: 'refund', payment_intent: 'pi_ads' }],
    ['charge.refund.updated', { object: 'refund', payment_intent: 'pi_ads' }],
    ['charge.dispute.created', { object: 'dispute', payment_intent: 'pi_ads' }],
    ['charge.dispute.funds_withdrawn', { object: 'dispute', payment_intent: 'pi_ads' }],
    ['charge.dispute.funds_reinstated', { object: 'dispute', payment_intent: 'pi_ads' }],
    ['charge.dispute.closed', { object: 'dispute', payment_intent: 'pi_ads' }],
  ];

  it('routes a refund or dispute on an ads top-up payment to the ads module, not to the store reconciler', async () => {
    const { adsBilling } = await import('../../src/modules/ads/ads.billing.js');
    (adsBilling.topupOfPayment as Mock).mockImplementation(async (pi: string) => (pi === 'pi_ads' ? 't1' : null));
    for (const [type, object] of reversals) {
      const response = await send({ id: `evt_${type}`, type, data: { object } });
      expect([type, response.status, response.body]).toEqual([type, 200, { received: true }]);
    }
    expect(adsBilling.handleStripeReversal).toHaveBeenCalledTimes(reversals.length);
    expect(adsBilling.handleStripeReversal).toHaveBeenCalledWith(expect.objectContaining({ type: 'charge.refunded' }), 't1', 'pi_ads', expect.anything());
    expect(realMoneyService.reconcileReversals).not.toHaveBeenCalled();
    expect(storeService.logWebhookReceived).toHaveBeenCalledTimes(reversals.length);
  });

  it('leaves the same events for a player payment with the store reconciler, exactly as before', async () => {
    const { adsBilling } = await import('../../src/modules/ads/ads.billing.js');
    (adsBilling.topupOfPayment as Mock).mockImplementation(async (pi: string) => (pi === 'pi_ads' ? 't1' : null));
    for (const [type, object] of reversals) {
      const player = JSON.parse(JSON.stringify(object).replaceAll('pi_ads', 'pi_player'));
      expect((await send({ id: `evt_${type}`, type, data: { object: player } })).status).toBe(200);
    }
    expect(adsBilling.handleStripeReversal).not.toHaveBeenCalled();
    expect(realMoneyService.reconcileReversals).toHaveBeenCalledTimes(reversals.length);
    expect(realMoneyService.reconcileReversals).toHaveBeenCalledWith(expect.objectContaining({ type: 'charge.dispute.closed' }), 'pi_player');
    // An event the store never reconciled (no payment on it) is not looked up at all.
    (adsBilling.topupOfPayment as Mock).mockClear();
    expect((await send({ id: 'evt_other', type: 'payment_intent.succeeded', data: { object: { object: 'payment_intent', id: 'pi_ads' } } })).status).toBe(200);
    expect((await send({ id: 'evt_nopi', type: 'charge.refunded', data: { object: { object: 'charge', payment_intent: null } } })).status).toBe(200);
    expect(adsBilling.topupOfPayment).not.toHaveBeenCalled();
  });

  it('asks Stripe to retry when an ads reversal cannot be applied', async () => {
    const { adsBilling } = await import('../../src/modules/ads/ads.billing.js');
    (adsBilling.topupOfPayment as Mock).mockResolvedValue('t1');
    (adsBilling.handleStripeReversal as Mock).mockRejectedValueOnce(new Error('stripe down'));
    const response = await send({ id: 'evt_fail_r', type: 'charge.refunded', data: { object: { object: 'charge', payment_intent: 'pi_ads', captured: true } } });
    expect([response.status, response.body]).toEqual([500, { code: 'WEBHOOK_PROCESSING_FAILED' }]);
    expect(realMoneyService.reconcileReversals).not.toHaveBeenCalled();
  });
});
