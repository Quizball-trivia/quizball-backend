import { describe, expect, it, vi } from 'vitest';
import type { TransactionSql } from '../../src/db/index.js';
import { storeRepo } from '../../src/modules/store/store.repo.js';

function transactionReturning(rows: unknown[]) {
  const unsafe = vi.fn().mockResolvedValue(rows);
  return {
    tx: { unsafe } as unknown as TransactionSql,
    unsafe,
  };
}

describe('storeRepo fractional wallet mutations', () => {
  it('applies an exact minor-unit delta in one guarded update', async () => {
    const wallet = {
      coins: 25,
      coin_fraction_minor: 75,
    };
    const { tx, unsafe } = transactionReturning([wallet]);

    await expect(storeRepo.adjustWalletMinorInTx(tx, 'user-1', -125))
      .resolves.toEqual(wallet);

    const [statement, parameters] = unsafe.mock.calls[0] as [string, unknown[]];
    expect(statement).toContain('coins::bigint * 100 + coin_fraction_minor::bigint + $1::bigint >= 0');
    expect(statement).toContain('RETURNING coins, coin_fraction_minor, coin_debt_minor\n');
    expect(statement).not.toContain('tickets');
    expect(parameters).toEqual([-125, 'user-1']);
  });

  it('returns null when the atomic balance guards reject the update', async () => {
    const { tx } = transactionReturning([]);

    await expect(storeRepo.adjustWalletMinorInTx(tx, 'user-1', -1))
      .resolves.toBeNull();
  });

  it('converts existing whole-coin adjustments to minor units', async () => {
    const wallet = {
      coins: 37,
      coin_fraction_minor: 42,
    };
    const { tx, unsafe } = transactionReturning([wallet]);

    await expect(storeRepo.adjustWalletInTx(tx, 'user-1', 12))
      .resolves.toEqual(wallet);

    expect(unsafe.mock.calls[0]?.[1]).toEqual([1_200, 'user-1']);
  });

  it('rejects non-integer financial deltas before querying', async () => {
    const { tx, unsafe } = transactionReturning([]);

    await expect(storeRepo.adjustWalletMinorInTx(tx, 'user-1', 0.5))
      .rejects.toThrow(RangeError);
    await expect(storeRepo.adjustWalletInTx(tx, 'user-1', 1.25))
      .rejects.toThrow(RangeError);
    expect(unsafe).not.toHaveBeenCalled();
  });
});

describe('storeRepo exact transaction logs', () => {
  it('derives exact minor units from a legacy whole-coin delta', async () => {
    const { tx, unsafe } = transactionReturning([{ id: 'log-1' }]);

    await storeRepo.insertTransactionLogInTx(tx, {
      eventType: 'manual_adjustment_succeeded',
      outcome: 'success',
      coinsDelta: -25,
    });

    const parameters = unsafe.mock.calls[0]?.[1] as unknown[];
    expect(parameters[8]).toBe(-25);
    expect(parameters[9]).toBe(-2_500);
  });

  it('binds every column to its own value in column order', async () => {
    const { tx, unsafe } = transactionReturning([{ id: 'log-1' }]);

    await storeRepo.insertTransactionLogInTx(tx, {
      eventType: 'manual_adjustment_succeeded',
      outcome: 'success',
      purchaseId: 'purchase-1',
      userId: 'user-1',
      actorUserId: 'actor-1',
      productId: 'product-1',
      stripeCheckoutId: 'cs_1',
      stripePaymentIntent: 'pi_1',
      coinsDelta: 7,
      coinsDeltaMinor: 700,
      inventoryDelta: { avatar: 1 },
      reason: 'reason-1',
      errorCode: 'code-1',
      errorMessage: 'message-1',
      requestId: 'request-1',
      metadata: { note: 'meta' },
      idempotencyKey: 'key-1',
    });

    const [statement, parameters] = unsafe.mock.calls[0] as [string, unknown[]];
    const columns = statement
      .match(/INSERT INTO store_transaction_logs \(([^)]*)\)/)![1]
      .split(',')
      .map((column) => column.trim());
    const placeholders = statement
      .match(/VALUES \(([^)]*)\)/)![1]
      .split(',')
      .map((placeholder) => placeholder.trim().replace(/::jsonb$/, ''));
    expect(placeholders).toEqual(columns.map((_, index) => `$${index + 1}`));
    expect(Object.fromEntries(columns.map((column, index) => [column, parameters[index]]))).toEqual({
      event_type: 'manual_adjustment_succeeded',
      outcome: 'success',
      purchase_id: 'purchase-1',
      user_id: 'user-1',
      actor_user_id: 'actor-1',
      product_id: 'product-1',
      stripe_checkout_id: 'cs_1',
      stripe_payment_intent: 'pi_1',
      coins_delta: 7,
      coins_delta_minor: 700,
      inventory_delta: '{"avatar":1}',
      reason: 'reason-1',
      error_code: 'code-1',
      error_message: 'message-1',
      request_id: 'request-1',
      metadata: '{"note":"meta"}',
      idempotency_key: 'key-1',
    });
  });

  it('stores an exact minor delta while retaining the legacy integer field', async () => {
    const { tx, unsafe } = transactionReturning([{ id: 'log-1' }]);

    await storeRepo.insertTransactionLogInTx(tx, {
      eventType: 'road_to_goal_payout',
      outcome: 'success',
      coinsDeltaMinor: 2_575,
    });

    const [statement, parameters] = unsafe.mock.calls[0] as [string, unknown[]];
    expect(statement).toContain('coins_delta_minor');
    expect(parameters[8]).toBe(25);
    expect(parameters[9]).toBe(2_575);
  });
});
