import type { TransactionSql } from '../../db/index.js';
import type { VerifiedReceipt } from './native-receipts.js';

// A timestamp taken before an HTTP call cannot tell which response is fresh.
// Commit only if nobody else applied an observation during this store read.
// On contention the caller must fetch current provider state again.
// Keep the previous value as text through the driver to preserve PostgreSQL microseconds.
export async function saveNativeObservation(
  tx: TransactionSql,
  receipt: VerifiedReceipt,
  previous: string | null,
) {
  const [saved] = await tx.unsafe<{ stamp: string }[]>(
    `UPDATE native_store_intents
       SET checked_at=greatest(clock_timestamp(), checked_at + interval '1 microsecond'),
           paid_until=$4, renewing=$5, billing_hold=$6
     WHERE id=$1 AND reference=$2 AND checked_at IS NOT DISTINCT FROM $3::text::timestamptz
     RETURNING (extract(epoch FROM checked_at)*1000000)::bigint::text AS stamp`,
    [
      receipt.intent,
      receipt.reference,
      previous,
      receipt.until ?? null,
      receipt.renewing ?? null,
      !!receipt.billingHold,
    ],
  );
  return saved?.stamp;
}
