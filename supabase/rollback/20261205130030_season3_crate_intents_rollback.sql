-- Rollback for 20261205130030_season3_crate_intents.sql. Run after the application is rolled back. Opened intents are
-- mirrored by their receipts (store_crate_opens keeps the request ids, so replays still work without this table);
-- refused intents only record refusals. A pending intent is a confirmed open that has not settled: while any exists the
-- table is kept (this refuses), so a delayed request can't be run later without its intent. The lock is taken NOWAIT.
-- Re-runnable: a second run finds no table and does nothing.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
DO $$
BEGIN
  IF to_regclass('public.store_crate_intents') IS NULL THEN
    RETURN;
  END IF;
  LOCK TABLE public.store_crate_intents IN ACCESS EXCLUSIVE MODE NOWAIT;
  IF EXISTS (SELECT 1 FROM public.store_crate_intents WHERE status = 'pending') THEN
    RAISE EXCEPTION 'store_crate_intents holds pending crate opens; not dropped (roll back the application only: SEASON3_CRATES_ENABLED off)';
  END IF;
  DROP TABLE public.store_crate_intents;
END $$;
COMMIT;
