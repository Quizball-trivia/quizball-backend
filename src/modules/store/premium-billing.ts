import type Stripe from 'stripe';
import { Router } from 'express';
import { z } from 'zod';
import { logger } from '../../core/logger.js';
import { config } from '../../core/config.js';
import { ConflictError, NotFoundError } from '../../core/errors.js';
import { sql } from '../../db/index.js';
import { authMiddleware } from '../../http/middleware/auth.js';
import { validate } from '../../http/middleware/validate.js';
import { assertCapability } from '../users/capabilities.js';
import { membership, plans, premiumTestOn, type Plan } from './premium.js';
import { stripe } from './stripe.js';

type Account = {
  user_id: string;
  attempt: string;
  plan: Plan;
  checkout_id: string | null;
  subscription_id: string | null;
  state: string;
  revision: string;
};
function sandbox() {
  if (!stripe || !premiumTestOn()) throw new NotFoundError();
  return stripe;
}
const marker = 'quizball_premium_test';
const account = async (id: string) =>
  (await sql<Account[]>`SELECT * FROM premium_test_subscriptions WHERE user_id=${id}`)[0];

// Never trust return URL parameters or event ordering. Re-read the object associated with our own checkout.
export async function syncPremium(id: string) {
  const client = sandbox();
  for (let retry = 0; retry < 3; retry++) {
    const row = await account(id);
    if (!row?.checkout_id) return membership(id);
    let subscription = row.subscription_id;
    if (!subscription) {
      const session = await client.checkout.sessions.retrieve(row.checkout_id);
      if (
        session.livemode ||
        session.mode !== 'subscription' ||
        session.metadata?.attempt !== row.attempt ||
        session.metadata?.product !== marker ||
        session.client_reference_id !== id
      )
        throw new ConflictError();
      if (session.status === 'expired') {
        await sql`UPDATE premium_test_subscriptions SET state='expired', revision=revision+1
          WHERE attempt=${row.attempt} AND revision=${row.revision}`;
        return membership(id);
      }
      if (session.status !== 'complete' || !session.subscription) return membership(id);
      subscription = typeof session.subscription === 'string' ? session.subscription : session.subscription.id;
    }
    const sub = await client.subscriptions.retrieve(subscription, { expand: ['latest_invoice'] });
    const item = sub.items.data[0];
    if (
      sub.livemode ||
      sub.metadata.product !== marker ||
      sub.metadata.attempt !== row.attempt ||
      sub.items.data.length !== 1 ||
      item?.quantity !== 1 ||
      item.price.currency !== 'usd' ||
      item.price.unit_amount !== plans[row.plan] ||
      item.price.recurring?.interval !== row.plan ||
      item.price.recurring.interval_count !== 1
    )
      throw new ConflictError('Unexpected test subscription');
    const invoice = typeof sub.latest_invoice === 'object' ? sub.latest_invoice : null;
    const paid = sub.status === 'active' && invoice?.status === 'paid' && invoice.amount_paid >= plans[row.plan];
    const changed = await sql.unsafe(
      `UPDATE premium_test_subscriptions SET subscription_id=$1,
      state=$2,
      cancel_at_end=$3, paid_until=$4,
      checked_at=now(), revision=revision+1 WHERE attempt=$5 AND revision=$6
      RETURNING 1`,
      [
        sub.id,
        paid ? 'active' : sub.status === 'active' ? 'unpaid' : sub.status,
        sub.cancel_at_period_end,
        paid ? new Date(item.current_period_end * 1000) : null,
        row.attempt,
        row.revision,
      ]
    );
    if (changed.length === 1) return membership(id);
  }
  throw new ConflictError('Subscription is updating. Please retry.');
}

export async function startPremium(id: string, plan: Plan) {
  const client = sandbox();
  const origin = new URL(config.PREMIUM_TEST_RETURN_ORIGIN);
  if (!['localhost', '127.0.0.1'].includes(origin.hostname)) throw new ConflictError('Local checkout only');
  let current = await account(id);
  if (current?.state === 'pending' && !current.checkout_id && current.plan !== plan) {
    // Recover an interrupted response using the original idempotency key before switching plans.
    await openSession(client, origin, current);
    current = await account(id);
  }
  if (current?.checkout_id && current.state === 'pending') {
    const prior = await client.checkout.sessions.retrieve(current.checkout_id);
    if (prior.status === 'open' && current.plan === plan && prior.url) return { url: prior.url };
    if (prior.status === 'open') await client.checkout.sessions.expire(prior.id);
    await syncPremium(id);
  }
  // The unique account and Stripe idempotency key protect concurrent clicks and retries after a lost response.
  const [row] = await sql<Account[]>`INSERT INTO premium_test_subscriptions AS p(user_id,plan)
    VALUES(${id},${plan}) ON CONFLICT(user_id) DO UPDATE SET
      attempt=CASE WHEN p.state='pending' THEN p.attempt ELSE gen_random_uuid() END,
      plan=excluded.plan,state='pending',checkout_id=NULL,subscription_id=NULL,paid_until=NULL,
      cancel_at_end=false,checked_at=now(),revision=p.revision+1
    WHERE p.state IN ('canceled','expired','incomplete_expired')
      OR (p.state='pending' AND p.plan=excluded.plan AND p.checkout_id IS NULL)
    RETURNING *`;
  if (!row) throw new ConflictError('An existing subscription or checkout needs attention.');
  return openSession(client, origin, row);
}

async function openSession(client: Stripe, origin: URL, row: Account) {
  const { user_id: id, plan } = row;
  const metadata = { product: marker, attempt: row.attempt };
  const session = await client.checkout.sessions
    .create(
      {
        mode: 'subscription',
        client_reference_id: id,
        metadata,
        subscription_data: { metadata },
        payment_method_types: ['card'],
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: 'usd',
              unit_amount: plans[plan],
              recurring: { interval: plan },
              product_data: { name: 'Quizball Premium (test)' },
            },
          },
        ],
        success_url: origin.origin + '/store?premium=success',
        cancel_url: origin.origin + '/store?premium=cancelled',
      },
      { idempotencyKey: 'premium_' + row.attempt }
    )
    .catch(async (error) => {
      // Only a definitive rejection releases the attempt. Network errors retry the same key.
      if (error.type === 'StripeInvalidRequestError' && error.statusCode === 400) {
        await sql`UPDATE premium_test_subscriptions SET state='expired',revision=revision+1
        WHERE attempt=${row.attempt} AND checkout_id IS NULL`;
      }
      throw error;
    });
  if (!session.url || session.livemode) throw new ConflictError();
  const saved = await sql`UPDATE premium_test_subscriptions SET checkout_id=${session.id}
    WHERE user_id=${id} AND attempt=${row.attempt} RETURNING user_id`;
  if (!saved.length) throw new ConflictError();
  return { url: session.url };
}

export async function setRenewal(id: string, renew: boolean) {
  const client = sandbox();
  const row = await account(id);
  if (!row?.subscription_id) throw new NotFoundError();
  await client.subscriptions.update(row.subscription_id, { cancel_at_period_end: !renew });
  return syncPremium(id);
}

// Consume only our own sandbox sessions. A subscription must never enter one-time fulfilment.
export async function premiumEvent(event: Stripe.Event) {
  if (event.livemode || !premiumTestOn()) return false;
  const object = event.data.object;
  if (object.object === 'checkout.session' || object.object === 'subscription') {
    if (object.metadata?.product !== marker) return false;
    const [row] = await sql`SELECT user_id FROM premium_test_subscriptions
      WHERE attempt=${object.metadata.attempt} AND checkout_id IS NOT NULL`;
    if (row) await syncPremium(row.user_id);
    return true;
  }
  if (object.object === 'invoice') {
    const sub = object.parent?.subscription_details?.subscription;
    if (sub) {
      const [row] =
        await sql`SELECT user_id FROM premium_test_subscriptions WHERE subscription_id=${typeof sub === 'string' ? sub : sub.id}`;
      if (row) await syncPremium(row.user_id);
    }
  }
  return false;
}

// Local Stripe webhooks need a forwarding tunnel. Also reconcile in small batches without blocking the queue.
let reconcileTimer: NodeJS.Timeout | undefined;
export function startPremiumReconciliation() {
  if (!premiumTestOn() || reconcileTimer) return;
  let busy = false;
  reconcileTimer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const rows = await sql`UPDATE premium_test_subscriptions SET checked_at=now()
        WHERE user_id IN (SELECT user_id FROM premium_test_subscriptions
          WHERE checkout_id IS NOT NULL AND state NOT IN ('expired','canceled','incomplete_expired')
            AND checked_at < now() - CASE WHEN state='pending' OR paid_until<=now() THEN interval '30 seconds' ELSE interval '3 minutes' END
          ORDER BY checked_at LIMIT 10 FOR UPDATE SKIP LOCKED) RETURNING user_id`;
      for (const row of rows) {
        await syncPremium(row.user_id).catch(() => logger.warn('Premium sandbox sync failed, retrying next cycle'));
      }
    } catch {
      logger.warn('Premium sandbox reconciliation unavailable');
    } finally {
      busy = false;
    }
  }, 30_000);
  reconcileTimer.unref();
}

export const premiumRouter = Router();
premiumRouter.use(authMiddleware, (req, _res, next) => {
  sandbox();
  assertCapability(req.user!, 'wallet');
  next();
});
premiumRouter.post(
  '/checkout',
  validate({ body: z.object({ plan: z.enum(['month', 'year']) }).strict() }),
  async (req, res) => {
    res.json(await startPremium(req.user!.id, (req.validated.body as { plan: Plan }).plan));
  }
);
premiumRouter.post('/sync', async (req, res) => {
  res.json(await syncPremium(req.user!.id));
});
premiumRouter.post('/renewal', validate({ body: z.object({ renew: z.boolean() }).strict() }), async (req, res) => {
  res.json(await setRenewal(req.user!.id, (req.validated.body as { renew: boolean }).renew));
});
