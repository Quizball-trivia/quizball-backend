import { sql, type TransactionSql } from '../../db/index.js';
import { roadSkinSlugOf } from '../season-road/road.definitions.js';
import type { Json } from '../../db/types.js';
import type { StorePurchaseRow, StoreProductType } from './store.types.js';

export interface RealMoneyPurchaseRow extends StorePurchaseRow {
  grant_quote: Json | null;
  grant_result: Json | null;
  clawback: Json | null;
  tier_check: Json | null;
  withdrawal_waiver_at: string | null;
  reversal_due_at?: string | null;
}

export interface ChestClaimRow {
  user_id: string;
  chest_id: string;
  purchase_id: string;
  status: 'reserved' | 'granted';
}

export interface PurchaseStatusRow extends RealMoneyPurchaseRow {
  product_slug: string;
  product_type: StoreProductType;
}

/** Another Fan Kit the member paid for: product ids it gave or paid out as coins, slugs it left out. */
export interface OtherFanKit {
  /** Paid and not refunded in full. */
  live: boolean;
  gave: ReadonlySet<string>;
  paid: ReadonlySet<string>;
  skipped: ReadonlySet<string>;
  /** What its refund took back out of the inventory. */
  took: ReadonlySet<string>;
}

/** Season 3 real-money purchases: applied webhook events, purchases with their quote/result, once-only bundle claims. */
export const realMoneyRepo = {
  /** True when this Stripe event id was not applied yet (it is now recorded in the caller's transaction). */
  async recordWebhookEventInTx(tx: TransactionSql, eventId: string, eventType: string, objectId: string | null): Promise<boolean> {
    const rows = await tx.unsafe<Array<{ event_id: string }>>(
      `INSERT INTO store_webhook_events (event_id, event_type, object_id) VALUES ($1, $2, $3)
       ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
      [eventId, eventType, objectId]
    );
    return rows.length > 0;
  },

  async createPendingPurchaseInTx(
    tx: TransactionSql,
    data: { userId: string; productId: string; amountCents: number; currency: string; quote: Json }
  ): Promise<RealMoneyPurchaseRow> {
    const [row] = await tx.unsafe<RealMoneyPurchaseRow[]>(
      `INSERT INTO store_purchases (user_id, product_id, amount_cents, currency, status, grant_quote)
       VALUES ($1, $2, $3, $4, 'pending', $5::text::jsonb) RETURNING *`,
      [data.userId, data.productId, data.amountCents, data.currency, JSON.stringify(data.quote)]
    );
    return row;
  },

  async setCheckoutIdInTx(tx: TransactionSql, purchaseId: string, checkoutId: string): Promise<void> {
    await tx.unsafe(`UPDATE store_purchases SET stripe_checkout_id = $2 WHERE id = $1`, [purchaseId, checkoutId]);
  },

  async getPurchaseForUpdateInTx(tx: TransactionSql, purchaseId: string): Promise<RealMoneyPurchaseRow | null> {
    const [row] = await tx.unsafe<RealMoneyPurchaseRow[]>(`SELECT * FROM store_purchases WHERE id = $1 FOR UPDATE`, [purchaseId]);
    return row ?? null;
  },

  async getPurchase(purchaseId: string): Promise<RealMoneyPurchaseRow | null> {
    const [row] = await sql<RealMoneyPurchaseRow[]>`SELECT * FROM store_purchases WHERE id = ${purchaseId}`;
    return row ?? null;
  },

  /** The card-country check of a reduced-tier checkout (captured or voided). */
  async setTierCheckInTx(tx: TransactionSql, purchaseId: string, check: Json): Promise<void> {
    await tx.unsafe(`UPDATE store_purchases SET tier_check = $2::text::jsonb WHERE id = $1`, [purchaseId, JSON.stringify(check)]);
  },

  async getPurchaseByCheckoutIdForUpdateInTx(tx: TransactionSql, checkoutId: string): Promise<RealMoneyPurchaseRow | null> {
    const [row] = await tx.unsafe<RealMoneyPurchaseRow[]>(
      `SELECT * FROM store_purchases WHERE stripe_checkout_id = $1 FOR UPDATE`,
      [checkoutId]
    );
    return row ?? null;
  },

  /** The buyer's unpaid Auction pack checkouts. `lock` must be taken before the wallet row (fulfilment's order). */
  async pendingAuctionPackPurchasesInTx(tx: TransactionSql, userId: string, lock: boolean): Promise<RealMoneyPurchaseRow[]> {
    return tx.unsafe<RealMoneyPurchaseRow[]>(
      `SELECT p.* FROM store_purchases p JOIN store_products s ON s.id = p.product_id
       WHERE p.user_id = $1 AND p.status = 'pending' AND s.type = 'auction_pack'
       ORDER BY p.created_at, p.id${lock ? ' FOR UPDATE OF p' : ''}`,
      [userId]
    );
  },

  async markFailedInTx(tx: TransactionSql, purchaseId: string): Promise<boolean> {
    const rows = await tx.unsafe<Array<{ id: string }>>(
      `UPDATE store_purchases SET status = 'failed' WHERE id = $1 AND status = 'pending' RETURNING id`,
      [purchaseId]
    );
    return rows.length > 0;
  },

  /** A Season 3 purchase marked failed (its session response was lost) that Stripe reports paid after all; never one already refunded. */
  async markFailedPaidCompletedInTx(tx: TransactionSql, checkoutId: string, paymentIntentId: string | null): Promise<RealMoneyPurchaseRow | null> {
    const [row] = await tx.unsafe<RealMoneyPurchaseRow[]>(
      `UPDATE store_purchases SET status = 'completed', stripe_payment_intent = $2, fulfilled_at = NOW()
       WHERE stripe_checkout_id = $1 AND status = 'failed' AND grant_quote IS NOT NULL
         AND tier_check->>'outcome' IS DISTINCT FROM 'refunded' RETURNING *`,
      [checkoutId, paymentIntentId]
    );
    return row ?? null;
  },

  /** The webhook knows the purchase from the session metadata even if attaching the session id never committed. */
  async attachCheckoutIdInTx(tx: TransactionSql, purchaseId: string, checkoutId: string): Promise<void> {
    await tx.unsafe(
      `UPDATE store_purchases SET stripe_checkout_id = $2 WHERE id = $1 AND stripe_checkout_id IS NULL AND grant_quote IS NOT NULL`,
      [purchaseId, checkoutId]
    );
  },

  /** The reversal state reconciled from Stripe, and the status it implies (refunded when fully reversed). */
  async setReversalInTx(tx: TransactionSql, purchaseId: string, status: 'completed' | 'refunded', clawback: Json): Promise<void> {
    await tx.unsafe(
      `UPDATE store_purchases SET status = $2, clawback = $3::text::jsonb WHERE id = $1 AND status IN ('completed', 'refunded')`,
      [purchaseId, status, JSON.stringify(clawback)]
    );
  },

  async setClawbackInTx(tx: TransactionSql, purchaseId: string, clawback: Json): Promise<void> {
    await tx.unsafe(`UPDATE store_purchases SET clawback = $2::text::jsonb WHERE id = $1`, [purchaseId, JSON.stringify(clawback)]);
  },

  async getPurchaseByPaymentIntent(paymentIntentId: string): Promise<RealMoneyPurchaseRow | null> {
    const [row] = await sql<RealMoneyPurchaseRow[]>`
      SELECT * FROM store_purchases WHERE stripe_payment_intent = ${paymentIntentId} ORDER BY created_at ASC LIMIT 1`;
    return row ?? null;
  },

  /** Coins this member still owes from reversals (minor units); the wallet row must already be locked. */
  async getCoinDebtInTx(tx: TransactionSql, userId: string): Promise<number> {
    const [row] = await tx.unsafe<Array<{ debt: string | number }>>(`SELECT coin_debt_minor AS debt FROM users WHERE id = $1`, [userId]);
    return Number(row?.debt ?? 0);
  },

  /**
   * A debt row (positive: owed; negative: cancelled because the reversal was undone) and the member's outstanding total.
   * Coins the member gains later repay it first (trigger users_repay_coin_debt, 20261202140010).
   */
  async addCoinDebtInTx(tx: TransactionSql, userId: string, purchaseId: string, amountMinor: number, reason: string): Promise<void> {
    if (amountMinor === 0) return;
    await tx.unsafe(`UPDATE users SET coin_debt_minor = GREATEST(0, coin_debt_minor + $2) WHERE id = $1`, [userId, amountMinor]);
    await tx.unsafe(
      `INSERT INTO store_coin_debts (user_id, purchase_id, amount_minor, reason) VALUES ($1, $2, $3, $4)`,
      [userId, purchaseId, amountMinor, reason]
    );
  },

  /**
   * Of these, the looks this member has paid coins for, one by one or in a bundle (what it gave them, not all it holds). A look is sold only to who does not have
   * it, and nothing but a kit's own refund ever takes one away: once bought, the copy they hold is theirs.
   */
  async boughtLookIdsInTx(tx: TransactionSql, userId: string, productIds: string[]): Promise<Set<string>> {
    if (productIds.length === 0) return new Set();
    const rows = await tx.unsafe<Array<{ id: string }>>(
      `SELECT look.id FROM store_products look
       WHERE look.id = ANY($2::uuid[]) AND look.type IN ('avatar', 'cosmetic') AND EXISTS (
         SELECT 1 FROM store_purchases p
         WHERE p.user_id = $1 AND p.status = 'completed' AND p.currency = 'coins'
           AND (p.product_id = look.id OR EXISTS (
             -- (Written as a JSON string inside the jsonb by the older writer: see store.repo's receipts.)
             SELECT 1 FROM store_transaction_logs log WHERE log.purchase_id = p.id
               AND (CASE WHEN jsonb_typeof(log.inventory_delta) = 'string' THEN (log.inventory_delta #>> '{}')::jsonb ELSE log.inventory_delta END) ? look.slug)))`,
      [userId, productIds]
    );
    return new Set(rows.map((row) => row.id));
  },

  /**
   * Of these products, those the member also earned: an unrevoked earn receipt, or a Season Road level reached for it
   * (road_reward_receipts are written at the level-up even while the item grant itself is owed). A refund never takes
   * those. Called after the purchase and wallet locks.
   */
  async earnedProductIdsInTx(tx: TransactionSql, userId: string, productIds: string[]): Promise<Set<string>> {
    if (productIds.length === 0) return new Set();
    const rows = await tx.unsafe<Array<{ product_id: string }>>(
      `SELECT DISTINCT product_id FROM item_grant_receipts WHERE user_id = $1 AND product_id = ANY($2::uuid[]) AND revoked_at IS NULL`,
      [userId, productIds]
    );
    const earned = new Set(rows.map((row) => row.product_id));
    const [known] = await tx.unsafe<Array<{ ok: boolean }>>(`SELECT to_regclass('public.road_reward_receipts') IS NOT NULL AS ok`);
    if (!known?.ok) return earned;
    const receipts = await tx.unsafe<Array<{ road_season: number; level: number; reward_key: string }>>(
      `SELECT road_season, level, reward_key FROM road_reward_receipts WHERE user_id = $1 AND kind = 'skin'`,
      [userId]
    );
    const slugs = [...new Set(receipts.map(roadSkinSlugOf).filter((slug): slug is string => slug !== null))];
    if (slugs.length === 0) return earned;
    const road = await tx.unsafe<Array<{ id: string }>>(
      `SELECT id FROM store_products WHERE slug = ANY($1::text[]) AND id = ANY($2::uuid[])`,
      [slugs, productIds]
    );
    for (const row of road) earned.add(row.id);
    return earned;
  },

  /** Stale Season 3 checkouts for the reconciler, claimed (reconcile_checked_at) so replicas split the work. */
  async claimStalePendingInTx(tx: TransactionSql, olderThanMs: number, retryAfterMs: number, limit: number): Promise<RealMoneyPurchaseRow[]> {
    return tx.unsafe<RealMoneyPurchaseRow[]>(
      `UPDATE store_purchases SET reconcile_checked_at = now()
       WHERE id IN (
         SELECT id FROM store_purchases
         WHERE status = 'pending' AND grant_quote IS NOT NULL
           AND created_at < now() - make_interval(secs => $1::double precision / 1000)
           AND (reconcile_checked_at IS NULL OR reconcile_checked_at < now() - make_interval(secs => $2::double precision / 1000))
         ORDER BY created_at
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [olderThanMs, retryAfterMs, limit]
    );
  },

  /**
   * Charges owed back in full (duplicate once-only charges, non-qualifying reduced-tier captures), re-checked for 60
   * days in case a refund fails later; claimed (reconcile_checked_at) like the pending queue.
   */
  async claimOwedRefundsInTx(tx: TransactionSql, retryAfterMs: number, limit: number): Promise<Array<{ id: string }>> {
    return tx.unsafe<Array<{ id: string }>>(
      `UPDATE store_purchases SET reconcile_checked_at = now()
       WHERE id IN (
         SELECT id FROM store_purchases
         WHERE (grant_result ? 'duplicateOf' OR grant_result ? 'redundantOf' OR grant_result @> '{"nothingLeft":true}' OR tier_check->>'outcome' = 'refunded')
           AND (created_at > now() - interval '60 days' OR (grant_result->>'redundantAt')::timestamptz > now() - interval '60 days')
           AND (reconcile_checked_at IS NULL OR reconcile_checked_at < now() - make_interval(secs => $1::double precision / 1000))
         ORDER BY reconcile_checked_at NULLS FIRST, created_at, id
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id`,
      [retryAfterMs, limit]
    );
  },

  /** A reversal reached this purchase before its fulfilment: applied after it (or by the reconciler). */
  /** Moved to the latest reversal seen: only a Stripe read that started after it may clear it. */
  async markReversalDue(purchaseId: string): Promise<void> {
    await sql`UPDATE store_purchases SET reversal_due_at = now() WHERE id = ${purchaseId}`;
  },

  /** Cleared only by a snapshot whose Stripe read began after the marker (readAt: database clock, microseconds). */
  async clearReversalDueInTx(tx: TransactionSql, purchaseId: string, readAtMicros: number): Promise<void> {
    await tx.unsafe(
      `UPDATE store_purchases SET reversal_due_at = NULL
       WHERE id = $1 AND reversal_due_at IS NOT NULL AND (extract(epoch FROM reversal_due_at) * 1000000)::bigint <= $2::bigint`,
      [purchaseId, String(readAtMicros)]
    );
  },

  async reversalDueForCheckout(checkoutId: string): Promise<{ id: string; stripe_payment_intent: string | null } | null> {
    const [row] = await sql<Array<{ id: string; stripe_payment_intent: string | null }>>`
      SELECT id, stripe_payment_intent FROM store_purchases
      WHERE stripe_checkout_id = ${checkoutId} AND reversal_due_at IS NOT NULL AND grant_result IS NOT NULL`;
    return row ?? null;
  },

  /** Fulfilled purchases still owing a reversal that reached them first (the process stopped in between). */
  async claimReversalDueInTx(tx: TransactionSql, retryAfterMs: number, limit: number): Promise<Array<{ id: string; stripe_payment_intent: string | null }>> {
    return tx.unsafe<Array<{ id: string; stripe_payment_intent: string | null }>>(
      `UPDATE store_purchases SET reconcile_checked_at = now()
       WHERE id IN (
         SELECT id FROM store_purchases
         WHERE reversal_due_at IS NOT NULL AND grant_result IS NOT NULL AND status IN ('completed', 'refunded')
           AND (reconcile_checked_at IS NULL OR reconcile_checked_at < now() - make_interval(secs => $1::double precision / 1000))
         ORDER BY reversal_due_at
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, stripe_payment_intent`,
      [retryAfterMs, limit]
    );
  },

  async setWithdrawalWaiverInTx(tx: TransactionSql, purchaseId: string): Promise<void> {
    await tx.unsafe(`UPDATE store_purchases SET withdrawal_waiver_at = now() WHERE id = $1 AND withdrawal_waiver_at IS NULL`, [purchaseId]);
  },

  /** The later grant is the rebuy regardless of which dispute finished last. Only mark it if the
   * earlier purchase still covers every pack, including any that came as part of a bundle. */
  async markRedundantPackPurchase(otherId: string, restoringId: string): Promise<string | null> {
    const [row] = await sql.unsafe<{ id: string }[]>(
      `WITH grants AS (
         SELECT purchase_id, min(granted_at) AS granted, array_agg(pack_slug) AS packs
         FROM auction_pack_entitlements WHERE purchase_id IN ($1, $2) AND revoked_at IS NULL GROUP BY purchase_id
       )
       UPDATE store_purchases p
       SET grant_result = p.grant_result || jsonb_build_object('redundantOf', earlier.purchase_id, 'redundantAt', now()::text),
           reconcile_checked_at = NULL
       FROM grants later, grants earlier, store_purchases original
       WHERE (later.granted, later.purchase_id) > (earlier.granted, earlier.purchase_id)
         AND p.id = later.purchase_id AND original.id = earlier.purchase_id AND p.user_id = original.user_id
         AND p.status = 'completed' AND original.status = 'completed' AND later.packs <@ earlier.packs
         AND NOT (p.grant_result ? 'redundantOf') AND NOT (original.grant_result ? 'redundantOf')
       RETURNING p.id`,
      [otherId, restoringId]
    );
    return row?.id ?? null;
  },

  /** The sweep can run weeks later. Check every originally granted pack (even if the previous refund
   * temporarily revoked it) against the still-paid original. Retire a stale obligation before returning. */
  async recheckRedundantPackPurchase(purchaseId: string): Promise<boolean> {
    return sql.begin(async (tx) => {
      const [row] = await tx.unsafe<{ covered: boolean }[]>(
        `SELECT EXISTS (
           SELECT 1 FROM store_purchases original
           WHERE original.id = (p.grant_result->>'redundantOf')::uuid AND original.user_id = p.user_id
             AND original.status = 'completed' AND NOT (original.grant_result ? 'redundantOf')
             AND NOT EXISTS (
               SELECT pack_slug FROM auction_pack_entitlements WHERE purchase_id = p.id
               EXCEPT SELECT pack_slug FROM auction_pack_entitlements WHERE purchase_id = original.id AND revoked_at IS NULL
             )
         ) AS covered
         FROM store_purchases p WHERE p.id = $1 AND p.grant_result ? 'redundantOf'
           AND EXISTS (SELECT 1 FROM auction_pack_entitlements WHERE purchase_id = p.id)
         FOR UPDATE OF p`, [purchaseId]
      );
      if (row && !row.covered) {
        await tx.unsafe(`UPDATE store_purchases SET grant_result = grant_result - 'redundantOf' - 'redundantAt' WHERE id = $1`, [purchaseId]);
      }
      return row?.covered === true;
    });
  },

  async dropRedundantPending(purchaseId: string, settledId: string): Promise<void> {
    await sql.unsafe(
      `UPDATE store_purchases
       SET clawback = CASE WHEN jsonb_array_length((clawback->'redundantPending') - $2::text) = 0 THEN clawback - 'redundantPending'
                           ELSE jsonb_set(clawback, '{redundantPending}', (clawback->'redundantPending') - $2::text) END
       WHERE id = $1 AND clawback ? 'redundantPending'`,
      [purchaseId, settledId]
    );
  },

  /** Restores whose redundant purchases are not all settled (the process stopped in between); claimed like the others. */
  async claimRedundantPendingInTx(tx: TransactionSql, retryAfterMs: number, limit: number): Promise<Array<{ id: string }>> {
    return tx.unsafe<Array<{ id: string }>>(
      `UPDATE store_purchases SET reconcile_checked_at = now()
       WHERE id IN (
         SELECT id FROM store_purchases
         WHERE clawback ? 'redundantPending'
           AND (reconcile_checked_at IS NULL OR reconcile_checked_at < now() - make_interval(secs => $1::double precision / 1000))
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id`,
      [retryAfterMs, limit]
    );
  },

  async refundLoggedInTx(tx: TransactionSql, purchaseId: string, refundId: string): Promise<boolean> {
    const rows = await tx.unsafe<Array<{ one: number }>>(
      // Log metadata is stored as a JSON string by insertTransactionLogInTx; read either shape.
      `SELECT 1 AS one FROM store_transaction_logs
       WHERE purchase_id = $1
         AND (CASE WHEN jsonb_typeof(metadata) = 'string' THEN (metadata #>> '{}')::jsonb ELSE metadata END)->>'refundId' = $2
       LIMIT 1`,
      [purchaseId, refundId]
    );
    return rows.length > 0;
  },

  async saveGrantResultInTx(tx: TransactionSql, purchaseId: string, result: Json): Promise<void> {
    await tx.unsafe(`UPDATE store_purchases SET grant_result = $2::text::jsonb WHERE id = $1`, [purchaseId, JSON.stringify(result)]);
  },

  /** A once-only bundle (per account or per season): 'reserved' by the one open checkout, 'granted' once paid. */
  async getChestClaimInTx(tx: TransactionSql, userId: string, chestId: string, forUpdate = false): Promise<ChestClaimRow | null> {
    const [row] = await tx.unsafe<ChestClaimRow[]>(
      `SELECT user_id, chest_id, purchase_id, status FROM store_chest_claims WHERE user_id = $1 AND chest_id = $2${forUpdate ? ' FOR UPDATE' : ''}`,
      [userId, chestId]
    );
    return row ?? null;
  },

  async getChestClaim(userId: string, chestId: string): Promise<ChestClaimRow | null> {
    const [row] = await sql<ChestClaimRow[]>`
      SELECT user_id, chest_id, purchase_id, status FROM store_chest_claims WHERE user_id = ${userId} AND chest_id = ${chestId}`;
    return row ?? null;
  },

  /** Reserves the chest for this purchase: a new row, or one still reserved by `fromPurchaseId`. */
  async reserveChestClaimInTx(tx: TransactionSql, userId: string, chestId: string, purchaseId: string, fromPurchaseId: string | null): Promise<boolean> {
    const rows = fromPurchaseId
      ? await tx.unsafe<Array<{ user_id: string }>>(
          `UPDATE store_chest_claims SET purchase_id = $3, updated_at = now()
           WHERE user_id = $1 AND chest_id = $2 AND purchase_id = $4 AND status = 'reserved' RETURNING user_id`,
          [userId, chestId, purchaseId, fromPurchaseId]
        )
      : await tx.unsafe<Array<{ user_id: string }>>(
          `INSERT INTO store_chest_claims (user_id, chest_id, purchase_id, status) VALUES ($1, $2, $3, 'reserved')
           ON CONFLICT (user_id, chest_id) DO NOTHING RETURNING user_id`,
          [userId, chestId, purchaseId]
        );
    return rows.length > 0;
  },

  /** Paid: the claim is this purchase's for good (refunds never undo it). False when no claim was reserved for it. */
  async grantChestClaimInTx(tx: TransactionSql, purchaseId: string): Promise<boolean> {
    const rows = await tx.unsafe<Array<{ user_id: string }>>(
      `UPDATE store_chest_claims SET status = 'granted', updated_at = now() WHERE purchase_id = $1 AND status = 'reserved' RETURNING user_id`,
      [purchaseId]
    );
    return rows.length > 0;
  },

  /** A paid chest without its reservation (lost Stripe response) still uses the claim; returns the row now held. */
  async recordHonouredChestClaimInTx(tx: TransactionSql, userId: string, chestId: string, purchaseId: string): Promise<ChestClaimRow> {
    await tx.unsafe(
      `INSERT INTO store_chest_claims (user_id, chest_id, purchase_id, status) VALUES ($1, $2, $3, 'granted')
       ON CONFLICT (user_id, chest_id) DO UPDATE SET purchase_id = EXCLUDED.purchase_id, status = 'granted', updated_at = now()
       WHERE store_chest_claims.status = 'reserved'`,
      [userId, chestId, purchaseId]
    );
    return (await this.getChestClaimInTx(tx, userId, chestId))!;
  },

  async releaseChestClaimInTx(tx: TransactionSql, purchaseId: string): Promise<void> {
    await tx.unsafe(`DELETE FROM store_chest_claims WHERE purchase_id = $1 AND status = 'reserved'`, [purchaseId]);
  },

  /** Once-only claims used up (paid), each with whether its purchase was refunded in full since (the claim stays used). */
  async claimStates(userId: string): Promise<Map<string, boolean>> {
    const rows = await sql<Array<{ chest_id: string; refunded: boolean }>>`
      SELECT c.chest_id, (p.status = 'refunded') AS refunded
      FROM store_chest_claims c LEFT JOIN store_purchases p ON p.id = c.purchase_id
      WHERE c.user_id = ${userId} AND c.status = 'granted'
    `;
    return new Map(rows.map((row) => [row.chest_id, row.refunded === true]));
  },

  /** A paid claim given back (a Season Pass that had nothing left to grant): the season's pass stays buyable. */
  async releaseGrantedClaimInTx(tx: TransactionSql, purchaseId: string): Promise<void> {
    await tx.unsafe(`DELETE FROM store_chest_claims WHERE purchase_id = $1`, [purchaseId]);
  },

  /**
   * This member's other paid Fan Kits, refunded ones included: the shirts each gave, paid out as coins, or left out because
   * another kit had given them (`skipped`, slugs).
   */
  async otherFanKitsInTx(tx: TransactionSql, userId: string, exceptPurchaseId: string): Promise<OtherFanKit[]> {
    const rows = await tx.unsafe<Array<{ status: string; gave: string[]; paid: string[]; skipped: string[]; took: string[] }>>(
      `SELECT p.status,
              ARRAY(SELECT item->>'productId' FROM jsonb_array_elements(COALESCE(p.grant_result->'items', '[]'::jsonb)) AS item) AS gave,
              ARRAY(SELECT item->>'productId' FROM jsonb_array_elements(COALESCE(p.grant_result->'converted', '[]'::jsonb)) AS item) AS paid,
              ARRAY(SELECT jsonb_array_elements_text(COALESCE(p.grant_result->'skipped', '[]'::jsonb))) AS skipped,
              ARRAY(SELECT item->>'productId' FROM jsonb_array_elements(COALESCE(p.clawback->'items', '[]'::jsonb)) AS item) AS took
       FROM store_purchases p
       WHERE p.user_id = $1 AND p.id <> $2 AND p.status IN ('completed', 'refunded')
         AND p.grant_quote ? 'kit' AND p.grant_result IS NOT NULL`,
      [userId, exceptPurchaseId]
    );
    return rows.map((row) => ({ live: row.status === 'completed', gave: new Set(row.gave), paid: new Set(row.paid), skipped: new Set(row.skipped), took: new Set(row.took) }));
  },

  /** This member's Fan Kit checkouts that can still be paid, oldest first, locked. */
  async lockOpenFanKitsInTx(tx: TransactionSql, userId: string): Promise<RealMoneyPurchaseRow[]> {
    return tx.unsafe<RealMoneyPurchaseRow[]>(
      `SELECT * FROM store_purchases WHERE user_id = $1 AND status = 'pending' AND grant_quote ? 'kit' ORDER BY id FOR UPDATE`,
      [userId]
    );
  },

  /** Inventory rows of these products, locked, in product-id order (the order every inventory writer uses). */
  async lockInventoryInTx(tx: TransactionSql, userId: string, productIds: string[]): Promise<Map<string, number>> {
    if (productIds.length === 0) return new Map();
    const rows = await tx.unsafe<Array<{ product_id: string; quantity: number }>>(
      `SELECT product_id, quantity FROM user_inventory
       WHERE user_id = $1 AND product_id = ANY($2::uuid[]) ORDER BY product_id FOR UPDATE`,
      [userId, productIds]
    );
    return new Map(rows.map((row) => [row.product_id, row.quantity]));
  },

  /** Takes up to `quantity` units back; the row goes when nothing is left. Returns the units taken. */
  async takeInventoryInTx(tx: TransactionSql, userId: string, productId: string, quantity: number, held: number): Promise<number> {
    const taken = Math.min(quantity, held);
    if (taken <= 0) return 0;
    if (taken >= held) {
      await tx.unsafe(`DELETE FROM user_inventory WHERE user_id = $1 AND product_id = $2`, [userId, productId]);
    } else {
      await tx.unsafe(`UPDATE user_inventory SET quantity = quantity - $3 WHERE user_id = $1 AND product_id = $2`, [userId, productId, taken]);
    }
    return taken;
  },

  /**
   * Takes an avatar part off the figure when it is the one worn in its slot: an item whose ownership was taken back (a
   * refund, a lost dispute) must not stay on the avatar. The slot falls back to the default look. True when it was worn.
   */
  async unequipAvatarPartInTx(tx: TransactionSql, userId: string, slot: string, partId: string): Promise<boolean> {
    const rows = await tx.unsafe<Array<{ id: string }>>(
      `UPDATE users SET avatar_customization = avatar_customization - $2::text, updated_at = now()
        WHERE id = $1 AND avatar_customization->>$2::text = $3
        RETURNING id`,
      [userId, slot, partId],
    );
    return rows.length > 0;
  },

  async getPurchaseStatusForUser(userId: string, checkoutId: string): Promise<PurchaseStatusRow | null> {
    const [row] = await sql<PurchaseStatusRow[]>`
      SELECT sp.*, p.slug AS product_slug, p.type AS product_type
      FROM store_purchases sp
      JOIN store_products p ON p.id = sp.product_id
      WHERE sp.stripe_checkout_id = ${checkoutId} AND sp.user_id = ${userId}
      LIMIT 1
    `;
    return row ?? null;
  },
};
