-- Rollback for 20261204120000_season3_store_crates.sql. Run after the application is rolled back. The receipts are the
-- record of paid opens and their idempotency keys (a retry with a known request id replays instead of charging), so a
-- table holding any receipt is never dropped: this refuses. Only an empty table is dropped. The table lock is taken
-- NOWAIT, so the check and the drop see the same rows and the rollback never queues behind an open.
-- Re-runnable: a second run finds no table and does nothing.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
DO $$
BEGIN
  IF to_regclass('public.store_crate_opens') IS NULL THEN
    RETURN;
  END IF;
  LOCK TABLE public.store_crate_opens IN ACCESS EXCLUSIVE MODE NOWAIT;
  IF EXISTS (SELECT 1 FROM public.store_crate_opens) THEN
    RAISE EXCEPTION 'store_crate_opens holds paid crate receipts; not dropped (roll back the application only: SEASON3_CRATES_ENABLED off)';
  END IF;
  DROP TABLE public.store_crate_opens;
END $$;
