import { randomUUID } from 'node:crypto';
import type Stripe from 'stripe';
import { vi } from 'vitest';

interface FakeSession {
  id: string;
  url: string;
  status: 'open' | 'complete' | 'expired';
  params: Stripe.Checkout.SessionCreateParams;
  idempotencyKey?: string;
}

interface FakeIntent {
  id: string;
  status: 'requires_capture' | 'succeeded' | 'canceled';
  metadata: Record<string, string>;
  country: string | null;
  /** Presentment amount and currency (Adaptive Pricing), and what was captured of it. */
  amount: number;
  currency: string;
  received: number;
}

interface FakeRefund { id: string; amount: number; currency: string; status: 'pending' | 'succeeded' | 'failed' | 'canceled' }
interface FakeDispute { id: string; payment_intent: string; amount: number; currency: string; status: string }

/** A fake Stripe for the real-money DB suites: sessions and payment intents are made up, events are built from them. */
export function fakeStripe() {
  const sessions = new Map<string, FakeSession>();
  const intents = new Map<string, FakeIntent>();
  let failNext: { type: string; times: number } | null = null;
  const completed = new Map<string, Stripe.Checkout.Session>();
  const paged = <T,>(all: T[]) => Object.assign(Promise.resolve({ data: all.slice(0, 100), has_more: all.length > 100 }), {
    autoPagingToArray: async () => all,
  });
  const refunds = new Map<string, FakeRefund[]>();
  const disputes = new Map<string, FakeDispute>();
  const intentView = (intent: FakeIntent) => ({
    id: intent.id,
    status: intent.status,
    metadata: intent.metadata,
    amount: intent.amount,
    currency: intent.currency,
    amount_received: intent.status === 'succeeded' ? intent.received : 0,
    latest_charge: { id: `ch_${intent.id}`, payment_method_details: { card: { country: intent.country } } },
  });
  const client = {
    checkout: {
      sessions: {
        create: vi.fn(async (params: Stripe.Checkout.SessionCreateParams, options?: { idempotencyKey?: string }) => {
          if (failNext && failNext.times > 0) {
            failNext.times -= 1;
            throw Object.assign(new Error('stripe failed'), { type: failNext.type });
          }
          // Like Stripe: an empty string is an attempt to unset a parameter, refused for a product description.
          if (params.line_items?.some((line) => line.price_data?.product_data?.description === '')) {
            throw Object.assign(new Error("You passed an empty string for 'line_items[0][price_data][product_data][description]'"), { type: 'StripeInvalidRequestError' });
          }
          const replay = [...sessions.values()].find((existing) => options?.idempotencyKey && existing.idempotencyKey === options.idempotencyKey);
          if (replay) return { id: replay.id, url: replay.url };
          const id = `cs_test_${randomUUID().replaceAll('-', '')}`;
          const session: FakeSession = { id, url: `https://checkout.stripe.com/c/pay/${id}`, status: 'open', params, idempotencyKey: options?.idempotencyKey };
          sessions.set(id, session);
          return { id, url: session.url };
        }),
        expire: vi.fn(async (id: string) => {
          const session = sessions.get(id);
          if (!session || session.status !== 'open') throw new Error(`cannot expire ${session?.status}`);
          session.status = 'expired';
          return { id, status: 'expired' };
        }),
        retrieve: vi.fn(async (id: string) => completed.get(id) ?? ({ id, status: sessions.get(id)?.status, payment_intent: `pi_${id.slice(8)}` })),
      },
    },
    paymentIntents: {
      retrieve: vi.fn(async (id: string) => {
        const intent = intents.get(id);
        return intent ? intentView(intent) : { id, metadata: {} };
      }),
      capture: vi.fn(async (id: string) => {
        const intent = intents.get(id)!;
        if (intent.status === 'requires_capture') {
          intent.status = 'succeeded';
          intent.received = intent.amount;
        }
        return intentView(intent);
      }),
      cancel: vi.fn(async (id: string) => {
        const intent = intents.get(id)!;
        if (intent.status === 'requires_capture') intent.status = 'canceled';
        return intentView(intent);
      }),
    },
    charges: { retrieve: vi.fn() },
    refunds: {
      // Like Stripe: one page of 100, the rest only through auto-pagination.
      list: vi.fn(({ payment_intent }: { payment_intent: string }) => paged([...(refunds.get(payment_intent) ?? [])])),
      create: vi.fn(async ({ payment_intent }: { payment_intent: string }, options?: { idempotencyKey?: string }) => {
        const list = refunds.get(payment_intent) ?? [];
        const existing = list.find((refund) => refund.id === `re_${options?.idempotencyKey}`);
        if (existing) return existing;
        const intent = intents.get(payment_intent)!;
        const left = intent.received - list.filter((r) => r.status === 'succeeded' || r.status === 'pending').reduce((sum, r) => sum + r.amount, 0);
        if (left <= 0) throw new Error('Charge already refunded');
        const refund: FakeRefund = { id: `re_${options?.idempotencyKey ?? randomUUID()}`, amount: left, currency: intent.currency, status: 'succeeded' };
        refunds.set(payment_intent, [...list, refund]);
        return refund;
      }),
    },
    disputes: {
      list: vi.fn(({ payment_intent }: { payment_intent: string }) => paged([...disputes.values()].filter((d) => d.payment_intent === payment_intent))),
    },
  };
  const complete = (id: string, paymentStatus: Stripe.Checkout.Session.PaymentStatus, overrides: Partial<Stripe.Checkout.Session>): Stripe.Checkout.Session => {
    const session = sessions.get(id)!;
    if (session.status === 'expired') throw new Error('Checkout session expired');
    session.status = 'complete';
    const line = session.params.line_items![0].price_data!;
    return {
      id,
      object: 'checkout.session',
      mode: 'payment',
      payment_status: paymentStatus,
      status: 'complete',
      amount_total: line.unit_amount!,
      currency: line.currency,
      currency_conversion: null,
      payment_intent: `pi_${id.slice(8)}`,
      metadata: session.params.metadata as Record<string, string>,
      ...overrides,
    } as Stripe.Checkout.Session;
  };
  const intentFor = (session: Stripe.Checkout.Session, status: FakeIntent['status'], country: string | null): FakeIntent => ({
    id: session.payment_intent as string,
    status,
    metadata: sessions.get(session.id)!.params.payment_intent_data?.metadata as Record<string, string>,
    country,
    amount: session.amount_total!,
    currency: session.currency!,
    received: status === 'succeeded' ? session.amount_total! : 0,
  });
  return {
    client,
    sessions,
    intents,
    refunds,
    disputes,
    failCreate: (type: string, times = 1) => { failNext = { type, times }; },
    /** The signed Checkout session Stripe would send once paid (standard tier: captured at once). */
    paid(id: string, overrides: Partial<Stripe.Checkout.Session> = {}): Stripe.Checkout.Session {
      const session = complete(id, 'paid', overrides);
      intents.set(session.payment_intent as string, intentFor(session, 'succeeded', 'US'));
      completed.set(id, session);
      return session;
    },
    /** A reduced-tier session: the card was only authorized (manual capture), by a card from `country`. */
    authorized(id: string, country: string | null, overrides: Partial<Stripe.Checkout.Session> = {}): Stripe.Checkout.Session {
      const session = complete(id, 'unpaid', overrides);
      intents.set(session.payment_intent as string, intentFor(session, 'requires_capture', country));
      completed.set(id, session);
      return session;
    },
    /** A refund of `amount` (default: everything received) in `status`. */
    refund(pi: string, amount?: number, status: FakeRefund['status'] = 'succeeded'): FakeRefund {
      const intent = intents.get(pi)!;
      const refund: FakeRefund = { id: `re_${randomUUID().slice(0, 12)}`, amount: amount ?? intent.received, currency: intent.currency, status };
      refunds.set(pi, [...(refunds.get(pi) ?? []), refund]);
      return refund;
    },
    dispute(pi: string, status = 'needs_response', amount?: number): FakeDispute {
      const intent = intents.get(pi)!;
      const dispute: FakeDispute = { id: `dp_${randomUUID().slice(0, 12)}`, payment_intent: pi, amount: amount ?? intent.received, currency: intent.currency, status };
      disputes.set(dispute.id, dispute);
      return dispute;
    },
  };
}
