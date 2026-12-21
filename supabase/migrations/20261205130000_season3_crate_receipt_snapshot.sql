-- Season 3 crates hardening (BACKEND-COMPLETION-PLAN.md W3): each receipt keeps a snapshot of the prize as shown (the
-- full prize view incl. part), the hash of the crate version it was opened under, and how much of a duplicate payout
-- went to repay the member's coin debt. Nullable / constant-default columns: metadata-only. The check is added
-- NOT VALID (no scan under this file's exclusive lock) and validated by 20261205130020. Receipts written before this
-- migration have no snapshot and are rebuilt from the catalogue on replay, as before.
-- Rollback: supabase/rollback/20261205130000_season3_crate_receipt_snapshot_rollback.sql
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.store_crate_opens
  ADD COLUMN IF NOT EXISTS prize_snapshot jsonb,
  ADD COLUMN IF NOT EXISTS crate_hash text,
  ADD COLUMN IF NOT EXISTS coins_to_debt_minor bigint NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_store_crate_opens_to_debt' AND conrelid = 'public.store_crate_opens'::regclass) THEN
    ALTER TABLE public.store_crate_opens ADD CONSTRAINT chk_store_crate_opens_to_debt
      CHECK (coins_to_debt_minor >= 0 AND coins_to_debt_minor <= coins_back::bigint * 100) NOT VALID;
  END IF;
END $$;
