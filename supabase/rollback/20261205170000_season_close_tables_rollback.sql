-- Rollback of 20261205170000_season_close_tables.sql. Run by hand after the application is rolled back. The receipts are
-- the record of what a season close granted (coins, frames, stamps) and what makes a rerun write nothing: a database
-- holding any receipt is never touched, this refuses. Only a close with no receipt yet (a snapshot alone) is dropped.
-- Locks taken NOWAIT, so the check and the drop see the same rows. Re-runnable: a second run finds no table.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
DO $$
BEGIN
  IF to_regclass('public.season_close_receipts') IS NOT NULL THEN
    LOCK TABLE public.season_close_receipts IN ACCESS EXCLUSIVE MODE NOWAIT;
    IF EXISTS (SELECT 1 FROM public.season_close_receipts) THEN
      RAISE EXCEPTION 'season_close_receipts holds granted season-close rewards; not dropped (roll back the application only)';
    END IF;
  END IF;
  DROP TABLE IF EXISTS public.season_close_receipts;
  DROP TABLE IF EXISTS public.season_close_placements;
  DROP TABLE IF EXISTS public.season_close_runs;
END $$;
COMMIT;
