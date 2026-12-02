-- Season 3 real-money reconciler (store/real-money.reconcile.ts): a checkout whose webhook never arrived is looked up
-- in Stripe and fulfilled or closed by the same path. reconcile_checked_at marks the last look, so replicas split the
-- work and a row is retried at most every few minutes. Own file: only the store_purchases lock. Nullable, no default:
-- a metadata-only change.
-- Rollback: supabase/rollback/20261202140000_store_purchases_reconcile_rollback.sql
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.store_purchases ADD COLUMN IF NOT EXISTS reconcile_checked_at timestamptz;
