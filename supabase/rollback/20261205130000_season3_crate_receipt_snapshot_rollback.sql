-- Rollback for 20261205130000_season3_crate_receipt_snapshot.sql. Run after the application is rolled back (older code
-- neither reads nor writes these columns; they are nullable or defaulted, so it keeps working with them in place).
-- Paid receipts are kept: if any receipt holds a snapshot, a contents hash or a debt split, the columns stay and this
-- only reports it. Otherwise the check and the three columns are dropped. The table lock is taken NOWAIT first, so the
-- check and the drop see the same rows and the rollback never queues behind an open.
-- Re-runnable: a second run finds no columns and does nothing.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
DO $$
DECLARE
  has_cols boolean;
  held bigint;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'store_crate_opens' AND column_name = 'prize_snapshot'
  ) INTO has_cols;
  IF NOT has_cols THEN
    RETURN;
  END IF;
  LOCK TABLE public.store_crate_opens IN ACCESS EXCLUSIVE MODE NOWAIT;
  SELECT count(*) INTO held FROM public.store_crate_opens
  WHERE prize_snapshot IS NOT NULL OR crate_hash IS NOT NULL OR coins_to_debt_minor <> 0;
  IF held > 0 THEN
    RAISE NOTICE 'store_crate_opens: % receipt(s) hold a prize snapshot, hash or debt split; columns kept', held;
    RETURN;
  END IF;
  ALTER TABLE public.store_crate_opens
    DROP CONSTRAINT IF EXISTS chk_store_crate_opens_to_debt,
    DROP COLUMN IF EXISTS coins_to_debt_minor,
    DROP COLUMN IF EXISTS crate_hash,
    DROP COLUMN IF EXISTS prize_snapshot;
END $$;
COMMIT;
