import { Router } from 'express';
import { z } from 'zod';
import { config } from '../../core/config.js';
import { ConflictError, NotFoundError } from '../../core/errors.js';
import { sql } from '../../db/index.js';
import { authMiddleware } from '../../http/middleware/auth.js';
import { validate } from '../../http/middleware/validate.js';
import { assertCapability } from '../users/capabilities.js';
import { nativeNotifications } from './native-notifications.js';
import { announceAuctionPacksChanged } from '../auction/v2/auction2.pack-access.js';
import { lockPremiumCheckout, membership } from './premium.js';
import { deliverNativeIntent, nativePackSale, nativeQuote } from './real-money.service.js';
import {
  accountId,
  platformSchema,
  products,
  sandbox,
  subscription,
  verifyReceipt,
} from './native-receipts.js';

const start = z
  .object({
    platform: platformSchema,
    slug: z.string().min(1).max(120),
    choice: z.string().min(1).max(120).optional(),
    quoteHash: z.string().min(1).max(128).optional(),
  })
  .strict();
const verify = z
  .object({
    platform: platformSchema,
    sku: z.string().min(1).max(255),
    proof: z.string().min(1).max(4096),
  })
  .strict();

export const nativeBilling = Router();
nativeBilling.use('/notifications', nativeNotifications);
nativeBilling.use(authMiddleware, (req, _res, next) => {
  assertCapability(req.user!, 'wallet');
  next();
});
function salesEnabled(slug: string) {
  if (!config.REAL_MONEY_ENABLED) return false;
  return !subscription(slug) || (sandbox ? config.PREMIUM_TEST_ENABLED : config.PREMIUM_LIVE_ENABLED);
}
nativeBilling.get('/products/:platform', async (req, res) => {
  const platform = platformSchema.safeParse(req.params.platform);
  if (!platform.success) throw new NotFoundError();
  const catalog = products(platform.data).map((item) => ({ ...item, enabled: salesEnabled(item.slug) }));
  res.set('Cache-Control', 'private, no-store').json({ products: catalog });
});

nativeBilling.post('/prepare', validate({ body: start }), async (req, res) => {
  const { platform, slug, choice, quoteHash } = req.validated.body as z.infer<typeof start>;
  const userId = req.user!.id;
  const item = products(platform).find((p) => p.slug === slug);
  if (!item || !salesEnabled(slug)) throw new NotFoundError();
  const sale = subscription(slug) ? undefined : await nativePackSale(slug);
  const id = await sql.begin(async (tx) => {
    const plan = subscription(slug);
    if (plan) {
      const existing = await lockPremiumCheckout(tx, userId, { platform, sku: item.sku });
      if (existing) return existing;
    }
    const purchase = plan ? null : await nativeQuote(tx, userId, slug, choice ?? null, sale);
    if (purchase && purchase.hash !== quoteHash) throw new ConflictError('Offer changed');
    const [intent] = await tx.unsafe<{ id: string }[]>(
      `
      INSERT INTO native_store_intents(user_id,sandbox,platform,sku,slug,product_id,quote)
      VALUES ($1,$2,$3,$4,$5,$6,$7::text::jsonb) RETURNING id`,
      [
        userId,
        sandbox,
        platform,
        item.sku,
        slug,
        purchase?.productId ?? null,
        purchase ? JSON.stringify(purchase.quote) : null,
      ],
    );
    return intent.id;
  });
  res.json({ id, account: accountId(userId), sku: item.sku });
});

nativeBilling.post('/verify', validate({ body: verify }), async (req, res) => {
  const { platform, sku, proof } = req.validated.body as z.infer<typeof verify>;
  const userId = req.user!.id;
  const [{ requestedAt }] = await sql<
    { requestedAt: string }[]
  >`SELECT clock_timestamp()::text AS "requestedAt"`;
  const receipt = await verifyReceipt(platform, proof, userId, sku);
  const result = await sql.begin(async (tx) => {
    const [intent] = await tx.unsafe<
      { reference: string | null; slug: string; purchase_id: string | null }[]
    >(
      `
      SELECT reference,slug,purchase_id FROM native_store_intents
      WHERE id=$1 AND user_id=$2 AND sandbox=$3 AND platform=$4 AND sku=$5 FOR UPDATE`,
      [receipt.intent, userId, sandbox, platform, sku],
    );
    if (
      !intent ||
      (intent.reference && intent.reference !== receipt.reference) ||
      subscription(intent.slug) !== !!receipt.until
    )
      throw new ConflictError('Purchase account mismatch');
    if (intent.purchase_id) {
      const [granted] = await tx.unsafe(`SELECT 1 FROM store_purchases WHERE id=$1 AND user_id=$2
        AND status='completed' AND grant_result IS NOT NULL AND NOT
          (grant_result ? 'duplicateOf' OR grant_result ? 'redundantOf' OR grant_result @> '{"nothingLeft":true}')`,
        [intent.purchase_id, userId]);
      if (!granted) throw new ConflictError('This purchase needs store support');
      return { purchaseId: intent.purchase_id, replayed: true };
    }
    await tx.unsafe(
      `UPDATE native_store_intents SET reference=$2,paid_until=$3,renewing=$4,checked_at=$5
      WHERE id=$1 AND (checked_at IS NULL OR checked_at <= $5)`,
      [receipt.intent, receipt.reference, receipt.until ?? null, receipt.renewing ?? null, requestedAt],
    );
    if (receipt.until) return { premium: await membership(userId, tx) };
    return { ...(await deliverNativeIntent(tx, receipt.intent, userId)), replayed: false };
  });
  if ('needsRefund' in result) throw new ConflictError('This purchase needs store support');
  if ('packsChanged' in result && result.packsChanged) announceAuctionPacksChanged(userId);
  res.json({ ...result, intentId: receipt.intent });
});
