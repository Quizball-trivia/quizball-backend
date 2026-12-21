-- Rollback of 20261211150000_season_awards.sql. Run by hand after the application is rolled back. The receipts are the
-- record of what a season-awards run granted (badges, titles, frames) and what makes a rerun write nothing: a database
-- holding any receipt is never touched, this refuses. A frozen result with no receipt yet is dropped.
-- Locks taken NOWAIT, so the check and the drop see the same rows. Re-runnable: a second run finds no table.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
DO $$
BEGIN
  IF to_regclass('public.season_award_receipts') IS NOT NULL THEN
    LOCK TABLE public.season_award_receipts IN ACCESS EXCLUSIVE MODE NOWAIT;
    IF EXISTS (SELECT 1 FROM public.season_award_receipts) THEN
      RAISE EXCEPTION 'season_award_receipts holds granted season awards; not dropped (roll back the application only)';
    END IF;
  END IF;
  DROP TABLE IF EXISTS public.season_award_receipts;
  DROP TABLE IF EXISTS public.season_tots;
  DROP TABLE IF EXISTS public.season_awards;
  DROP TABLE IF EXISTS public.season_recaps;
  DROP TABLE IF EXISTS public.season_award_runs;
  IF to_regclass('public.runtime_switches') IS NOT NULL THEN
    DELETE FROM public.runtime_switches WHERE key = 'season_recap';
  END IF;
END $$;
COMMIT;
