-- A refund or dispute that reached a purchase before it was fulfilled: stamped here so it is applied once the purchase
-- is fulfilled, and by the reconciler if the process stops in between. Cleared when the reversal state is applied.
--
-- Rollback: ALTER TABLE public.store_purchases DROP COLUMN IF EXISTS reversal_due_at;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.store_purchases ADD COLUMN IF NOT EXISTS reversal_due_at timestamptz;
