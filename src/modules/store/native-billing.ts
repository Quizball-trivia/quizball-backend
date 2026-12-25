import { Router } from 'express';
import { z } from 'zod';
import { config } from '../../core/config.js';
import { ConflictError, NotFoundError } from '../../core/errors.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { authMiddleware } from '../../http/middleware/auth.js';
import { validate } from '../../http/middleware/validate.js';
import { assertCapability } from '../users/capabilities.js';
import { nativeNotifications } from './native-notifications.js';
import { announceAuctionPacksChanged } from '../auction/v2/auction2.pack-access.js';
import { saveNativeObservation } from './native-observation.js';
import { deliverNativeIntent, nativePackSale, nativeQuote } from './real-money.service.js';
import {
  accountId,
  platformSchema,
  products,
  sandbox,
  readStorePurchase,
  type Platform,
} from './native-receipts.js';

const start = z
  .object({
    platform: platformSchema,
    slug: z.string().min(1).max(120),
    choice: z.string().min(1).max(160).optional(),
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
nativeBilling.get('/products/:platform', async (req, res) => {
  const platform = platformSchema.safeParse(req.params.platform);
  if (!platform.success) throw new NotFoundError();
  const catalog = await nativeCatalog(req.user!.id, platform.data);
  res.set('Cache-Control', 'private, no-store').json({ products: catalog });
});

// Deploying code can precede the native migration. Once installed, the ledger stays.
let ledgerInstalled = false;
export async function nativeRecordsAvailable(q: TransactionSql | typeof sql) {
  if (ledgerInstalled || config.NATIVE_IAP_ENABLED) return true;
  const [row] = await q.unsafe<{ installed: boolean }[]>(
    "SELECT to_regclass('public.native_store_intents') IS NOT NULL AS installed");
  if (row?.installed) ledgerInstalled = true;
  return ledgerInstalled;
}

// Delisted products still have to be discoverable by the device restore path.
// Only a current server mapping can start a sale.
export async function nativeCatalog(owner: string, platform: Platform) {
  const catalog = products(platform).map((item) => ({ ...item, enabled: config.REAL_MONEY_ENABLED }));
  if (!(await nativeRecordsAvailable(sql))) return catalog;
  const history = await sql<{ sku: string; slug: string }[]>`
    SELECT DISTINCT ON (sku) sku,slug FROM native_store_intents
    WHERE user_id=${owner} AND sandbox=${sandbox} AND platform=${platform}
    ORDER BY sku,created_at DESC`;
  for (const { sku, slug } of history) {
    if (!slug.startsWith('premium_') && !catalog.some((item) => item.sku === sku))
      catalog.push({ sku, slug, enabled: false });
  }
  return catalog;
}

nativeBilling.post('/prepare', validate({ body: start }), async (req, res) => {
  const { platform, slug, choice, quoteHash } = req.validated.body as z.infer<typeof start>;
  const userId = req.user!.id;
  const item = products(platform).find((p) => p.slug === slug);
  if (!item || !config.REAL_MONEY_ENABLED) throw new NotFoundError();
  const sale = await nativePackSale(slug);
  const id = await sql.begin(async (tx) => {
    const purchase = await nativeQuote(tx, userId, slug, choice ?? null, sale);
    if (purchase.hash !== quoteHash) throw new ConflictError('Offer changed');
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
        purchase.productId,
        JSON.stringify(purchase.quote),
      ],
    );
    return intent.id;
  });
  res.json({ id, account: accountId(userId), sku: item.sku });
});

nativeBilling.post('/verify', validate({ body: verify }), async (req, res) => {
  const { platform, sku, proof } = req.validated.body as z.infer<typeof verify>;
  res.json(await verifyNativePurchase(req.user!.id, platform, sku, proof));
});

export async function verifyNativePurchase(userId: string, platform: Platform, sku: string, proof: string) {
  // Premium subscriptions were removed: an old subscription intent (no product) is never verified.
  const [known] = await sql`
    SELECT 1 FROM native_store_intents
    WHERE user_id=${userId} AND sandbox=${sandbox} AND platform=${platform} AND sku=${sku} AND product_id IS NOT NULL
    LIMIT 1`;
  if (!known) throw new NotFoundError();
  const read = () => readStorePurchase(platform, proof, userId, sku, false);
  const first = await read();

  // Bind without granting. A notification before this commit cannot find the
  // owner, so never grant based on the first read. From this point onwards a
  // concurrent notification can find the purchase and invalidate a stale read.
  await sql.begin(async (tx) => {
    const [intent] = await tx.unsafe<{ reference: string | null }[]>(
      `SELECT reference FROM native_store_intents
       WHERE id=$1 AND user_id=$2 AND sandbox=$3 AND platform=$4 AND sku=$5 AND product_id IS NOT NULL FOR UPDATE`,
      [first.intent, userId, sandbox, platform, sku],
    );
    if (!intent || (intent.reference && intent.reference !== first.reference))
      throw new ConflictError('Purchase account mismatch');
    if (intent.reference) return;
    await tx.unsafe('UPDATE native_store_intents SET reference=$2 WHERE id=$1', [first.intent, first.reference]);
  });

  for (let attempt = 0; attempt < 3; attempt++) {
    const [before] = await sql<{ stamp: string | null }[]>`
      SELECT checked_at::text AS stamp FROM native_store_intents WHERE id=${first.intent} AND user_id=${userId}`;
    if (!before) throw new NotFoundError();
    const receipt = await read();
    if (receipt.intent !== first.intent || receipt.reference !== first.reference)
      throw new ConflictError('Purchase binding mismatch');
    const result = await sql.begin(async (tx) => {
      if (!(await saveNativeObservation(tx, receipt, before.stamp))) return null;
      const [intent] = await tx.unsafe<{ purchase_id: string | null }[]>(
        'SELECT purchase_id FROM native_store_intents WHERE id=$1',
        [receipt.intent],
      );
      if (intent.purchase_id) {
        const [granted] = await tx.unsafe(
          `SELECT 1 FROM store_purchases WHERE id=$1 AND user_id=$2
          AND status='completed' AND grant_result IS NOT NULL AND NOT
            (grant_result ? 'duplicateOf' OR grant_result ? 'redundantOf' OR grant_result @> '{"nothingLeft":true}')`,
          [intent.purchase_id, userId],
        );
        if (!granted) throw new ConflictError('This purchase needs store support');
        return { purchaseId: intent.purchase_id, replayed: true };
      }
      return { ...(await deliverNativeIntent(tx, receipt.intent, userId)), replayed: false };
    });
    if (!result) continue;
    if ('needsRefund' in result) throw new ConflictError('This purchase needs store support');
    if ('packsChanged' in result && result.packsChanged) announceAuctionPacksChanged(userId);
    return { ...result, intentId: receipt.intent };
  }
  throw new ConflictError('Purchase is updating. Please retry.');
}
