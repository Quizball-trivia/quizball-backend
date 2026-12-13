import { sql, type TransactionSql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import type {
  StoreProductRow,
  StorePurchaseRow,
  StoreTransactionLogRow,
  StoreTxEventType,
  StoreTxOutcome,
  UserInventoryWithProductRow,
  WalletRow,
  WalletStateRow,
} from './store.types.js';
import type { ListStoreTransactionsQuery } from './store.schemas.js';
import {
  minorToWholeCoinsTruncated,
  wholeCoinsToMinor,
} from './coin-amount.js';

interface CreatePurchaseInput {
  userId: string;
  productId: string;
  amountCents: number;
  currency: string;
  /** Purchase intent (coin purchases): unique per user; a retry with it replays this purchase. */
  requestId?: string | null;
  requestSlug?: string | null;
}

export interface PurchaseReceiptRow {
  purchase_id: string;
  request_id: string;
  request_slug: string | null;
  amount_cents: number;
  product_slug: string;
  product_type: StoreProductRow['type'];
  inventory_delta: Json | null;
}

export interface TransactionLogInput {
  eventType: StoreTxEventType;
  outcome: StoreTxOutcome;
  purchaseId?: string | null;
  userId?: string | null;
  actorUserId?: string | null;
  productId?: string | null;
  stripeCheckoutId?: string | null;
  stripePaymentIntent?: string | null;
  coinsDelta?: number;
  coinsDeltaMinor?: number;
  ticketsDelta?: number;
  inventoryDelta?: unknown;
  reason?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  requestId?: string | null;
  metadata?: unknown;
  idempotencyKey?: string | null;
}

interface ListStoreTransactionResult {
  items: StoreTransactionLogRow[];
  total: number;
}

interface LatestTicketPackPurchaseRow {
  purchased_at: string;
}

interface CompareAndSetTicketsStateInput {
  userId: string;
  observedTickets: number;
  observedTicketsRefillStartedAt: string | null;
  tickets: number;
  ticketsRefillStartedAt: string | null;
}

function transactionCoinDeltas(data: TransactionLogInput): {
  coinsDelta: number;
  coinsDeltaMinor: number;
} {
  const coinsDelta = data.coinsDelta
    ?? minorToWholeCoinsTruncated(data.coinsDeltaMinor ?? 0);
  const coinsDeltaMinor = data.coinsDeltaMinor
    ?? wholeCoinsToMinor(coinsDelta);

  return { coinsDelta, coinsDeltaMinor };
}

async function adjustWalletMinorInTx(
  tx: TransactionSql,
  userId: string,
  coinsDeltaMinor: number,
  ticketsDelta = 0
): Promise<WalletRow | null> {
  if (!Number.isSafeInteger(coinsDeltaMinor)) {
    throw new RangeError('coinsDeltaMinor must be a safe integer');
  }
  if (!Number.isSafeInteger(ticketsDelta)) {
    throw new RangeError('ticketsDelta must be a safe integer');
  }

  const [row] = await tx.unsafe<WalletRow[]>(
    `
    UPDATE users
    SET
      coins = (
        (coins::bigint * 100 + coin_fraction_minor::bigint + $1::bigint) / 100
      )::integer,
      coin_fraction_minor = (
        (coins::bigint * 100 + coin_fraction_minor::bigint + $1::bigint) % 100
      )::smallint,
      tickets = tickets + $2,
      updated_at = NOW()
    WHERE id = $3
      AND coins::bigint * 100 + coin_fraction_minor::bigint + $1::bigint >= 0
      AND tickets + $2 >= 0
    RETURNING coins, coin_fraction_minor, coin_debt_minor, tickets
    `,
    [coinsDeltaMinor, ticketsDelta, userId]
  );
  return row ?? null;
}

const baseLogsWhereClause = (
  query: ListStoreTransactionsQuery
) => sql`
  (${query.userId ?? null}::uuid IS NULL OR l.user_id = ${query.userId ?? null})
  AND (${query.purchaseId ?? null}::uuid IS NULL OR l.purchase_id = ${query.purchaseId ?? null})
  AND (${query.eventType ?? null}::text IS NULL OR l.event_type = ${query.eventType ?? null})
  AND (${query.outcome ?? null}::text IS NULL OR l.outcome = ${query.outcome ?? null})
  AND (${query.from ?? null}::timestamptz IS NULL OR l.created_at >= ${query.from ?? null}::timestamptz)
  AND (${query.to ?? null}::timestamptz IS NULL OR l.created_at <= ${query.to ?? null}::timestamptz)
`;

export const storeRepo = {
  async listActiveProducts(): Promise<StoreProductRow[]> {
    return sql<StoreProductRow[]>`
      SELECT *
      FROM store_products
      WHERE is_active = true
      ORDER BY sort_order ASC, created_at ASC
    `;
  },

  async getProductBySlug(slug: string, includeInactive = false): Promise<StoreProductRow | null> {
    const [row] = await sql<StoreProductRow[]>`
      SELECT *
      FROM store_products
      WHERE slug = ${slug}
        AND (${includeInactive}::boolean = true OR is_active = true)
      LIMIT 1
    `;
    return row ?? null;
  },

  async getProductBySlugInTx(
    tx: TransactionSql,
    slug: string,
    includeInactive = false
  ): Promise<StoreProductRow | null> {
    const [row] = await tx.unsafe<StoreProductRow[]>(
      `
      SELECT *
      FROM store_products
      WHERE slug = $1
        AND ($2::boolean = true OR is_active = true)
      LIMIT 1
      `,
      [slug, includeInactive]
    );
    return row ?? null;
  },

  async getProductById(id: string): Promise<StoreProductRow | null> {
    const [row] = await sql<StoreProductRow[]>`
      SELECT *
      FROM store_products
      WHERE id = ${id}
      LIMIT 1
    `;
    return row ?? null;
  },

  async getProductByIdInTx(tx: TransactionSql, id: string): Promise<StoreProductRow | null> {
    const [row] = await tx.unsafe<StoreProductRow[]>(
      `
      SELECT *
      FROM store_products
      WHERE id = $1
      LIMIT 1
      `,
      [id]
    );
    return row ?? null;
  },

  async createPurchase(data: CreatePurchaseInput): Promise<StorePurchaseRow> {
    const [row] = await sql<StorePurchaseRow[]>`
      INSERT INTO store_purchases (
        user_id,
        product_id,
        amount_cents,
        currency,
        status
      )
      VALUES (
        ${data.userId},
        ${data.productId},
        ${data.amountCents},
        ${data.currency},
        'pending'
      )
      RETURNING *
    `;
    return row;
  },

  async createCompletedPurchaseInTx(
    tx: TransactionSql,
    data: CreatePurchaseInput
  ): Promise<StorePurchaseRow> {
    // Without an intent the insert names only the original columns, so legacy purchases don't depend on the
    // request_id migration (20261127200000) having run.
    if (!data.requestId) {
      const [row] = await tx.unsafe<StorePurchaseRow[]>(
        `
        INSERT INTO store_purchases (user_id, product_id, amount_cents, currency, status, fulfilled_at)
        VALUES ($1, $2, $3, $4, 'completed', NOW())
        RETURNING *
        `,
        [data.userId, data.productId, data.amountCents, data.currency]
      );
      return row;
    }
    const [row] = await tx.unsafe<StorePurchaseRow[]>(
      `
      INSERT INTO store_purchases (
        user_id, product_id, amount_cents, currency, status, fulfilled_at, request_id, request_slug
      )
      VALUES ($1, $2, $3, $4, 'completed', NOW(), $5, $6)
      RETURNING *
      `,
      [data.userId, data.productId, data.amountCents, data.currency, data.requestId, data.requestSlug ?? null]
    );
    return row;
  },

  /** The completed coin purchase made with this intent id (and what it granted), if any. */
  async findPurchaseReceiptInTx(
    tx: TransactionSql,
    userId: string,
    requestId: string
  ): Promise<PurchaseReceiptRow | null> {
    const [row] = await tx.unsafe<PurchaseReceiptRow[]>(
      `
      SELECT
        sp.id AS purchase_id,
        sp.request_id,
        sp.request_slug,
        sp.amount_cents,
        product.slug AS product_slug,
        product.type AS product_type,
        (
          -- insertTransactionLogInTx stores the delta as a JSON string inside jsonb; unwrap either shape.
          SELECT CASE WHEN jsonb_typeof(l.inventory_delta) = 'string'
            THEN (l.inventory_delta #>> '{}')::jsonb ELSE l.inventory_delta END
          FROM store_transaction_logs l
          WHERE l.purchase_id = sp.id
            AND l.event_type = 'fulfillment_succeeded'
          ORDER BY l.created_at ASC
          LIMIT 1
        ) AS inventory_delta
      FROM store_purchases sp
      JOIN store_products product ON product.id = sp.product_id
      WHERE sp.user_id = $1
        AND sp.request_id = $2
      LIMIT 1
      `,
      [userId, requestId]
    );
    return row ?? null;
  },

  async getProductsBySlugsInTx(
    tx: TransactionSql,
    slugs: string[],
    options: { forShare?: boolean } = {}
  ): Promise<StoreProductRow[]> {
    if (slugs.length === 0) return [];
    return tx.unsafe<StoreProductRow[]>(
      `SELECT * FROM store_products WHERE slug = ANY($1::text[]) ORDER BY id${options.forShare ? ' FOR SHARE' : ''}`,
      [slugs]
    );
  },

  /** product id → quantity owned, for the given products. */
  async getInventoryQuantitiesInTx(
    tx: TransactionSql,
    userId: string,
    productIds: string[]
  ): Promise<Map<string, number>> {
    if (productIds.length === 0) return new Map();
    const rows = await tx.unsafe<Array<{ product_id: string; quantity: number }>>(
      `
      SELECT product_id, quantity
      FROM user_inventory
      WHERE user_id = $1
        AND product_id = ANY($2::uuid[])
      `,
      [userId, productIds]
    );
    return new Map(rows.map((row) => [row.product_id, row.quantity]));
  },

  /**
   * Uses one unit of an inventory item in the caller's transaction: the row is locked, the last unit is DELETEd
   * (quantity must stay > 0), otherwise decremented. False when the user holds none — nothing changes then.
   */
  async consumeInventoryItemInTx(tx: TransactionSql, userId: string, productId: string): Promise<boolean> {
    const [row] = await tx.unsafe<Array<{ id: string; quantity: number }>>(
      `
      SELECT id, quantity
      FROM user_inventory
      WHERE user_id = $1
        AND product_id = $2
      FOR UPDATE
      `,
      [userId, productId]
    );
    if (!row) return false;
    if (row.quantity <= 1) {
      await tx.unsafe(`DELETE FROM user_inventory WHERE id = $1`, [row.id]);
    } else {
      await tx.unsafe(`UPDATE user_inventory SET quantity = quantity - 1 WHERE id = $1`, [row.id]);
    }
    return true;
  },

  async updatePurchaseStripeCheckoutId(id: string, stripeCheckoutId: string): Promise<void> {
    await sql`
      UPDATE store_purchases
      SET stripe_checkout_id = ${stripeCheckoutId}
      WHERE id = ${id}
    `;
  },

  async markPurchaseFailed(id: string): Promise<void> {
    await sql`
      UPDATE store_purchases
      SET
        status = 'failed'
      WHERE id = ${id}
        AND status = 'pending'
    `;
  },

  async getPurchaseByStripeCheckoutId(checkoutId: string): Promise<StorePurchaseRow | null> {
    const [row] = await sql<StorePurchaseRow[]>`
      SELECT *
      FROM store_purchases
      WHERE stripe_checkout_id = ${checkoutId}
      LIMIT 1
    `;
    return row ?? null;
  },

  async getPurchaseByStripeCheckoutIdInTx(
    tx: TransactionSql,
    checkoutId: string
  ): Promise<StorePurchaseRow | null> {
    const [row] = await tx.unsafe<StorePurchaseRow[]>(
      `
      SELECT *
      FROM store_purchases
      WHERE stripe_checkout_id = $1
      LIMIT 1
      `,
      [checkoutId]
    );
    return row ?? null;
  },

  async markPurchaseCompletedInTx(
    tx: TransactionSql,
    checkoutId: string,
    paymentIntentId: string | null
  ): Promise<StorePurchaseRow | null> {
    const [row] = await tx.unsafe<StorePurchaseRow[]>(
      `
      UPDATE store_purchases
      SET
        status = 'completed',
        stripe_payment_intent = $1,
        fulfilled_at = NOW()
      WHERE stripe_checkout_id = $2
        AND status = 'pending'
      RETURNING *
      `,
      [paymentIntentId, checkoutId]
    );
    return row ?? null;
  },

  async getWallet(userId: string): Promise<WalletStateRow | null> {
    const [row] = await sql<WalletStateRow[]>`
      SELECT coins, coin_fraction_minor, coin_debt_minor, tickets, tickets_refill_started_at
      FROM users
      WHERE id = ${userId}
      LIMIT 1
    `;
    return row ?? null;
  },

  async getWallets(userIds: string[]): Promise<Map<string, WalletStateRow>> {
    const uniqueUserIds = [...new Set(userIds)];
    if (uniqueUserIds.length === 0) return new Map();

    const rows = await sql<Array<WalletStateRow & { user_id: string }>>`
      SELECT id AS user_id, coins, coin_fraction_minor, coin_debt_minor, tickets, tickets_refill_started_at
      FROM users
      WHERE id = ANY(${sql.array(uniqueUserIds)}::uuid[])
    `;
    return new Map(rows.map(({ user_id, ...wallet }) => [user_id, wallet]));
  },

  async getWalletInTx(tx: TransactionSql, userId: string): Promise<WalletStateRow | null> {
    const [row] = await tx.unsafe<WalletStateRow[]>(
      `
      SELECT coins, coin_fraction_minor, coin_debt_minor, tickets, tickets_refill_started_at
      FROM users
      WHERE id = $1
      LIMIT 1
      `,
      [userId]
    );
    return row ?? null;
  },

  async getWalletForUpdateInTx(tx: TransactionSql, userId: string): Promise<WalletStateRow | null> {
    const [row] = await tx.unsafe<WalletStateRow[]>(
      `
      SELECT coins, coin_fraction_minor, coin_debt_minor, tickets, tickets_refill_started_at
      FROM users
      WHERE id = $1
      LIMIT 1
      FOR UPDATE
      `,
      [userId]
    );
    return row ?? null;
  },

  async compareAndSetTicketsStateInTx(
    tx: TransactionSql,
    input: CompareAndSetTicketsStateInput
  ): Promise<WalletStateRow | null> {
    const [row] = await tx.unsafe<WalletStateRow[]>(
      `
      UPDATE users
      SET
        tickets = $4,
        tickets_refill_started_at = $5::timestamptz,
        updated_at = NOW()
      WHERE id = $1
        AND tickets = $2
        -- The observed value went through a JS Date (milliseconds); older rows carry microseconds.
        AND date_trunc('milliseconds', tickets_refill_started_at) IS NOT DISTINCT FROM $3::timestamptz
      RETURNING coins, coin_fraction_minor, coin_debt_minor, tickets, tickets_refill_started_at
      `,
      [
        input.userId,
        input.observedTickets,
        input.observedTicketsRefillStartedAt,
        input.tickets,
        input.ticketsRefillStartedAt,
      ]
    );
    return row ?? null;
  },

  async adjustWalletInTx(
    tx: TransactionSql,
    userId: string,
    coinsDelta: number,
    ticketsDelta: number
  ): Promise<WalletRow | null> {
    return adjustWalletMinorInTx(
      tx,
      userId,
      wholeCoinsToMinor(coinsDelta),
      ticketsDelta
    );
  },

  adjustWalletMinorInTx,

  async addCoinsInTx(tx: TransactionSql, userId: string, amount: number): Promise<WalletRow | null> {
    return this.adjustWalletInTx(tx, userId, amount, 0);
  },

  async addTicketsInTx(tx: TransactionSql, userId: string, amount: number): Promise<WalletRow | null> {
    return this.adjustWalletInTx(tx, userId, 0, amount);
  },

  async setTicketsStateInTx(
    tx: TransactionSql,
    userId: string,
    tickets: number,
    ticketsRefillStartedAt: string | null
  ): Promise<WalletStateRow | null> {
    const [row] = await tx.unsafe<WalletStateRow[]>(
      `
      UPDATE users
      SET
        tickets = $1,
        tickets_refill_started_at = $2,
        updated_at = NOW()
      WHERE id = $3
      RETURNING coins, coin_fraction_minor, coin_debt_minor, tickets, tickets_refill_started_at
      `,
      [tickets, ticketsRefillStartedAt, userId]
    );
    return row ?? null;
  },

  async setWalletStateInTx(
    tx: TransactionSql,
    userId: string,
    wallet: {
      coins: number;
      tickets: number;
      ticketsRefillStartedAt: string | null;
    }
  ): Promise<WalletStateRow | null> {
    const [row] = await tx.unsafe<WalletStateRow[]>(
      `
      UPDATE users
      SET
        coins = $1,
        tickets = $2,
        tickets_refill_started_at = $3,
        updated_at = NOW()
      WHERE id = $4
      RETURNING coins, coin_fraction_minor, coin_debt_minor, tickets, tickets_refill_started_at
      `,
      [wallet.coins, wallet.tickets, wallet.ticketsRefillStartedAt, userId]
    );
    return row ?? null;
  },

  async getLatestCompletedTicketPackPurchase(userId: string): Promise<LatestTicketPackPurchaseRow | null> {
    const [row] = await sql<LatestTicketPackPurchaseRow[]>`
      SELECT COALESCE(sp.fulfilled_at, sp.created_at)::text AS purchased_at
      FROM store_purchases sp
      JOIN store_products product ON product.id = sp.product_id
      WHERE sp.user_id = ${userId}
        AND sp.status = 'completed'
        AND product.type = 'ticket_pack'
      ORDER BY COALESCE(sp.fulfilled_at, sp.created_at) DESC
      LIMIT 1
    `;
    return row ?? null;
  },

  // Non-tx rolling-window usage (see getTicketPackPurchaseWindowInTx).
  // Quantity-based: sums the tickets granted by each completed pack purchase
  // (metadata->>'tickets'; legacy rows without it count as 1) so the daily cap
  // limits TICKETS bought, not number of purchases.
  async getTicketPackPurchaseWindow(
    userId: string,
    sinceIso: string
  ): Promise<{ ticketCount: number; oldest_purchased_at: string | null }> {
    const [row] = await sql<{ ticket_count: string; oldest_purchased_at: string | null }[]>`
      SELECT
        COALESCE(SUM(COALESCE((product.metadata->>'tickets')::int, 1)), 0)::text AS ticket_count,
        MIN(COALESCE(sp.fulfilled_at, sp.created_at))::text AS oldest_purchased_at
      FROM store_purchases sp
      JOIN store_products product ON product.id = sp.product_id
      WHERE sp.user_id = ${userId}
        AND sp.status = 'completed'
        AND product.type = 'ticket_pack'
        AND COALESCE(sp.fulfilled_at, sp.created_at) >= ${sinceIso}::timestamptz
    `;
    return {
      ticketCount: row ? Number(row.ticket_count) : 0,
      oldest_purchased_at: row?.oldest_purchased_at ?? null,
    };
  },

  /**
   * Admin: void a user's completed ticket-pack purchases inside the rolling
   * window (marks them 'refunded', preserving history) so the per-24h purchase
   * cap no longer counts them and the user can buy again. Returns the number of
   * purchase rows voided. Same window/filters as getTicketPackPurchaseWindow.
   */
  async refundRecentTicketPurchasesInTx(
    tx: TransactionSql,
    userId: string,
    sinceIso: string
  ): Promise<number> {
    const result = await tx.unsafe(
      `
      UPDATE store_purchases sp
      SET status = 'refunded'
      FROM store_products product
      WHERE product.id = sp.product_id
        AND sp.user_id = $1
        AND sp.status = 'completed'
        AND product.type = 'ticket_pack'
        AND COALESCE(sp.fulfilled_at, sp.created_at) >= $2::timestamptz
      `,
      [userId, sinceIso]
    );
    return result.count;
  },

  async getLatestCompletedTicketPackPurchaseInTx(
    tx: TransactionSql,
    userId: string
  ): Promise<LatestTicketPackPurchaseRow | null> {
    const [row] = await tx.unsafe<LatestTicketPackPurchaseRow[]>(
      `
      SELECT COALESCE(sp.fulfilled_at, sp.created_at)::text AS purchased_at
      FROM store_purchases sp
      JOIN store_products product ON product.id = sp.product_id
      WHERE sp.user_id = $1
        AND sp.status = 'completed'
        AND product.type = 'ticket_pack'
      ORDER BY COALESCE(sp.fulfilled_at, sp.created_at) DESC
      LIMIT 1
      `,
      [userId]
    );
    return row ?? null;
  },

  // Rolling-window ticket-pack purchase usage: how many completed ticket-pack
  // purchases the user made since `sinceIso`, and the OLDEST one in that window
  // (used to compute when a purchase slot frees up).
  // Tx variant of getTicketPackPurchaseWindow (same quantity-based semantics).
  async getTicketPackPurchaseWindowInTx(
    tx: TransactionSql,
    userId: string,
    sinceIso: string
  ): Promise<{ ticketCount: number; oldest_purchased_at: string | null }> {
    const [row] = await tx.unsafe<{ ticket_count: string; oldest_purchased_at: string | null }[]>(
      `
      SELECT
        COALESCE(SUM(COALESCE((product.metadata->>'tickets')::int, 1)), 0)::text AS ticket_count,
        MIN(COALESCE(sp.fulfilled_at, sp.created_at))::text AS oldest_purchased_at
      FROM store_purchases sp
      JOIN store_products product ON product.id = sp.product_id
      WHERE sp.user_id = $1
        AND sp.status = 'completed'
        AND product.type = 'ticket_pack'
        AND COALESCE(sp.fulfilled_at, sp.created_at) >= $2::timestamptz
      `,
      [userId, sinceIso]
    );
    return {
      ticketCount: row ? Number(row.ticket_count) : 0,
      oldest_purchased_at: row?.oldest_purchased_at ?? null,
    };
  },

  async upsertInventoryInTx(
    tx: TransactionSql,
    userId: string,
    productId: string,
    quantity: number
  ): Promise<void> {
    await tx.unsafe(
      `
      INSERT INTO user_inventory (user_id, product_id, quantity)
      VALUES ($1, $2, $3)
      ON CONFLICT (user_id, product_id)
      DO UPDATE SET quantity = user_inventory.quantity + EXCLUDED.quantity
      `,
      [userId, productId, quantity]
    );
  },

  async getInventoryQuantityInTx(
    tx: TransactionSql,
    userId: string,
    productId: string
  ): Promise<number | null> {
    const [row] = await tx.unsafe<Array<{ quantity: number }>>(
      `
      SELECT quantity
      FROM user_inventory
      WHERE user_id = $1
        AND product_id = $2
      LIMIT 1
      FOR UPDATE
      `,
      [userId, productId]
    );
    return row?.quantity ?? null;
  },

  async deleteInventoryItemInTx(
    tx: TransactionSql,
    userId: string,
    productId: string
  ): Promise<number | null> {
    const deleted = await tx.unsafe<Array<{ product_id: string }>>(
      `
      DELETE FROM user_inventory
      WHERE user_id = $1
        AND product_id = $2
      RETURNING product_id
      `,
      [userId, productId]
    );
    return deleted.length > 0 ? 0 : null;
  },

  async decrementInventoryItemInTx(
    tx: TransactionSql,
    userId: string,
    productId: string
  ): Promise<number | null> {
    const [updated] = await tx.unsafe<Array<{ quantity: number }>>(
      `
      UPDATE user_inventory
      SET quantity = quantity - 1
      WHERE user_id = $1
        AND product_id = $2
        AND quantity > 0
      RETURNING quantity
      `,
      [userId, productId]
    );

    return updated?.quantity ?? null;
  },

  async listInventoryWithProducts(userId: string): Promise<UserInventoryWithProductRow[]> {
    return sql<UserInventoryWithProductRow[]>`
      SELECT
        ui.id as inventory_id,
        ui.user_id,
        ui.product_id,
        ui.quantity,
        ui.acquired_at,
        sp.slug as product_slug,
        sp.type as product_type,
        sp.name as product_name,
        sp.description as product_description,
        sp.metadata as product_metadata
      FROM user_inventory ui
      JOIN store_products sp ON sp.id = ui.product_id
      WHERE ui.user_id = ${userId}
      ORDER BY ui.acquired_at DESC, sp.sort_order ASC
    `;
  },

  async insertTransactionLog(data: TransactionLogInput): Promise<StoreTransactionLogRow> {
    const { coinsDelta, coinsDeltaMinor } = transactionCoinDeltas(data);
    const [row] = await sql<StoreTransactionLogRow[]>`
      INSERT INTO store_transaction_logs (
        event_type,
        outcome,
        purchase_id,
        user_id,
        actor_user_id,
        product_id,
        stripe_checkout_id,
        stripe_payment_intent,
        coins_delta,
        coins_delta_minor,
        tickets_delta,
        inventory_delta,
        reason,
        error_code,
        error_message,
        request_id,
        metadata,
        idempotency_key
      )
      VALUES (
        ${data.eventType},
        ${data.outcome},
        ${data.purchaseId ?? null},
        ${data.userId ?? null},
        ${data.actorUserId ?? null},
        ${data.productId ?? null},
        ${data.stripeCheckoutId ?? null},
        ${data.stripePaymentIntent ?? null},
        ${coinsDelta},
        ${coinsDeltaMinor},
        ${data.ticketsDelta ?? 0},
        ${sql.json((data.inventoryDelta ?? {}) as Json)},
        ${data.reason ?? null},
        ${data.errorCode ?? null},
        ${data.errorMessage ?? null},
        ${data.requestId ?? null},
        ${sql.json((data.metadata ?? {}) as Json)},
        ${data.idempotencyKey ?? null}
      )
      RETURNING *
    `;
    return row;
  },

  async insertTransactionLogInTx(
    tx: TransactionSql,
    data: TransactionLogInput
  ): Promise<StoreTransactionLogRow> {
    const { coinsDelta, coinsDeltaMinor } = transactionCoinDeltas(data);
    const [row] = await tx.unsafe<StoreTransactionLogRow[]>(
      `
      INSERT INTO store_transaction_logs (
        event_type,
        outcome,
        purchase_id,
        user_id,
        actor_user_id,
        product_id,
        stripe_checkout_id,
        stripe_payment_intent,
        coins_delta,
        coins_delta_minor,
        tickets_delta,
        inventory_delta,
        reason,
        error_code,
        error_message,
        request_id,
        metadata,
        idempotency_key
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8,
        $9, $10, $11, $12::jsonb, $13, $14, $15, $16, $17::jsonb, $18
      )
      RETURNING *
      `,
      [
        data.eventType,
        data.outcome,
        data.purchaseId ?? null,
        data.userId ?? null,
        data.actorUserId ?? null,
        data.productId ?? null,
        data.stripeCheckoutId ?? null,
        data.stripePaymentIntent ?? null,
        coinsDelta,
        coinsDeltaMinor,
        data.ticketsDelta ?? 0,
        JSON.stringify((data.inventoryDelta ?? {}) as Json),
        data.reason ?? null,
        data.errorCode ?? null,
        data.errorMessage ?? null,
        data.requestId ?? null,
        JSON.stringify((data.metadata ?? {}) as Json),
        data.idempotencyKey ?? null,
      ]
    );
    return row;
  },

  async findManualAdjustmentSuccessByIdempotencyKey(
    idempotencyKey: string
  ): Promise<StoreTransactionLogRow | null> {
    const [row] = await sql<StoreTransactionLogRow[]>`
      SELECT *
      FROM store_transaction_logs
      WHERE event_type = 'manual_adjustment_succeeded'
        AND idempotency_key = ${idempotencyKey}
      ORDER BY created_at DESC
      LIMIT 1
    `;
    return row ?? null;
  },

  async listTransactionLogs(
    query: ListStoreTransactionsQuery
  ): Promise<ListStoreTransactionResult> {
    const offset = (query.page - 1) * query.limit;

    const [totalRow] = await sql<{ total: number }[]>`
      SELECT COUNT(*)::int as total
      FROM store_transaction_logs l
      WHERE ${baseLogsWhereClause(query)}
    `;

    const items = await sql<StoreTransactionLogRow[]>`
      SELECT l.*
      FROM store_transaction_logs l
      WHERE ${baseLogsWhereClause(query)}
      ORDER BY l.created_at DESC
      LIMIT ${query.limit}
      OFFSET ${offset}
    `;

    return {
      items,
      total: totalRow?.total ?? 0,
    };
  },
};
