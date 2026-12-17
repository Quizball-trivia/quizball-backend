import { createHash } from 'node:crypto';
import { Environment, SignedDataVerifier } from '@apple/app-store-server-library';
import { Router } from 'express';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import { config } from '../../core/config.js';
import { sql } from '../../db/index.js';
import { realMoneyRepo } from './real-money.repo.js';
import { realMoneyService } from './real-money.service.js';
import {
  androidPackage,
  bundle,
  playReference,
  readStorePurchase,
  sandbox,
  subscription,
  type Platform,
} from './native-receipts.js';

type Notice = { platform: Platform; id: string; reference: string; proof: string; type: string };
const id = z.string().min(1).max(255);
const transactionNumber = z.string().regex(/^\d{1,40}$/);
let apple: SignedDataVerifier | undefined;

async function appleNotice(body: unknown): Promise<Notice | null> {
  const { signedPayload } = z.object({ signedPayload: z.string().min(1).max(65536) }).parse(body);
  if (!apple) {
    const roots = config
      .APP_STORE_ROOT_CERTS_BASE64!.split(',')
      .map((der) => Buffer.from(der.trim(), 'base64'));
    apple = new SignedDataVerifier(
      roots,
      true,
      sandbox ? Environment.SANDBOX : Environment.PRODUCTION,
      bundle,
      config.APP_STORE_APP_ID,
    );
  }
  const message = await apple.verifyAndDecodeNotification(signedPayload);
  if (!message.data?.signedTransactionInfo) return null;
  const tx = await apple.verifyAndDecodeTransaction(message.data.signedTransactionInfo);
  const type = id.parse(message.notificationType);
  if (!tx.expiresDate && !['REFUND', 'REFUND_REVERSED', 'REVOKE'].includes(type)) return null;
  return {
    platform: 'ios',
    id: id.parse(message.notificationUUID),
    type,
    reference: transactionNumber.parse(tx.expiresDate ? tx.originalTransactionId : tx.transactionId),
    proof: transactionNumber.parse(tx.transactionId),
  };
}

const keys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const token = z.string().min(1).max(4096);
const playEvent = z.object({
  packageName: z.literal(androidPackage),
  subscriptionNotification: z.object({ purchaseToken: token }).optional(),
  oneTimeProductNotification: z.object({ purchaseToken: token, notificationType: z.number() }).optional(),
  voidedPurchaseNotification: z.object({ purchaseToken: token }).optional(),
  testNotification: z.object({}).optional(),
});
export async function playNotice(
  body: unknown,
  authorization: string | undefined,
  jwks: JWTVerifyGetKey = keys,
): Promise<Notice | null> {
  const jwt = /^Bearer ([^\s]+)$/i.exec(authorization ?? '')?.[1];
  const audience = config.GOOGLE_PLAY_PUSH_AUDIENCE;
  if (!jwt || !audience || !config.GOOGLE_PLAY_PUSH_EMAIL || !config.GOOGLE_PLAY_PUSH_SUBSCRIPTION)
    throw Error();
  const { payload } = await jwtVerify(jwt, jwks, {
    issuer: ['accounts.google.com', 'https://accounts.google.com'],
    audience,
    algorithms: ['RS256'],
    requiredClaims: ['exp', 'iat'],
  });
  if (payload.email !== config.GOOGLE_PLAY_PUSH_EMAIL || payload.email_verified !== true) throw Error();
  const { message } = z
    .object({
      subscription: z.literal(config.GOOGLE_PLAY_PUSH_SUBSCRIPTION),
      message: z.object({ messageId: id, data: z.string().min(1).max(65536) }),
    })
    .parse(body);
  const event = playEvent.parse(JSON.parse(Buffer.from(message.data, 'base64').toString('utf8')));
  const {
    subscriptionNotification: sub,
    oneTimeProductNotification: item,
    voidedPurchaseNotification: voided,
    testNotification: test,
  } = event;
  if ([sub, item, voided, test].filter(Boolean).length !== 1) throw Error();
  if (test || (item && item.notificationType !== 2)) return null;
  const proof = token.parse((sub ?? item ?? voided)?.purchaseToken);
  return {
    platform: 'android',
    id: message.messageId,
    reference: playReference(proof),
    proof,
    type: sub ? 'subscription' : item ? 'cancelled' : 'voided',
  };
}

// Notifications are hints only. Never fulfill, transfer ownership or trust a
// claimed expiry. Re-read against the bound SKU and account outside of locks.
export async function reconcileNative(notice: Notice) {
  const { platform, reference, proof } = notice;
  const event = {
    id: [platform, sandbox ? 'test' : 'live', createHash('sha256').update(notice.id).digest('hex')].join(':'),
    type: platform + '.' + notice.type,
  };
  const [intent] = await sql<
    {
      id: string;
      user_id: string;
      slug: string;
      sku: string;
      purchase_id: string | null;
      amount_cents: number | null;
      currency: string | null;
      started: string;
    }[]
  >`SELECT i.id,i.user_id,i.slug,i.sku,i.purchase_id,p.amount_cents,p.currency,clock_timestamp()::text AS started
      FROM native_store_intents i LEFT JOIN store_purchases p ON p.id=i.purchase_id AND p.user_id=i.user_id
      WHERE i.platform=${platform} AND i.sandbox=${sandbox} AND i.reference=${reference}
      AND NOT EXISTS (SELECT 1 FROM store_webhook_events WHERE event_id=${event.id})`;
  if (!intent) return;
  const sub = subscription(intent.slug);
  const receipt = await readStorePurchase(platform, proof, intent.user_id, intent.sku, sub, true);
  if (receipt.reference !== reference || receipt.intent !== intent.id || sub !== !!receipt.until)
    throw Error('Purchase binding mismatch');
  if (receipt.until) {
    const until = receipt.until;
    await sql.begin(async (tx) => {
      if (!(await realMoneyRepo.recordWebhookEventInTx(tx, event.id, event.type, intent.id))) return;
      await tx.unsafe(
        `UPDATE native_store_intents SET paid_until=$1,renewing=$2,checked_at=$3
        WHERE id=$4 AND reference=$5 AND user_id=$6
        AND (checked_at IS NULL OR checked_at < $3)`,
        [until, !!receipt.renewing, intent.started, intent.id, reference, intent.user_id],
      );
    });
    return;
  }
  if (!intent.purchase_id || !intent.amount_cents || !intent.currency) throw Error('Missing purchase');
  // Only an explicit Apple reversal may reinstate a previously refunded item.
  // Use the same internal quote on both sides of the full reversal ratio.
  if (!receipt.revoked && !(platform === 'ios' && notice.type === 'REFUND_REVERSED')) return;
  const [clock] = await sql<
    { t: string }[]
  >`SELECT (extract(epoch FROM ${intent.started}::timestamptz)*1000000)::bigint::text AS t`;
  await realMoneyService.applyReversalSnapshot(event, null, intent.purchase_id, {
    readAt: Number(clock.t),
    currency: intent.currency,
    receivedCents: intent.amount_cents,
    refundedCents: receipt.revoked ? intent.amount_cents : 0,
    disputedCents: 0,
    failedRefunds: 0,
    refundIds: receipt.revoked ? [event.id] : [],
    disputeIds: [],
  });
}

export const nativeNotifications = Router();
for (const platform of ['ios', 'android'] as const) {
  nativeNotifications.post('/' + platform, async (req, res) => {
    const enabled =
      platform === 'ios'
        ? config.APP_STORE_ROOT_CERTS_BASE64 && (sandbox || config.APP_STORE_APP_ID)
        : config.GOOGLE_PLAY_PUSH_AUDIENCE &&
          config.GOOGLE_PLAY_PUSH_EMAIL &&
          config.GOOGLE_PLAY_PUSH_SUBSCRIPTION;
    if (!enabled) return res.sendStatus(503);
    let notice;
    try {
      notice =
        platform === 'ios'
          ? await appleNotice(req.body)
          : await playNotice(req.body, req.get('authorization'));
    } catch {
      return res.sendStatus(401);
    }
    try {
      if (notice) await reconcileNative(notice);
      return res.sendStatus(204);
    } catch {
      // Allow provider retries. Never forward receipts or credentials to logs.
      return res.sendStatus(503);
    }
  });
}
