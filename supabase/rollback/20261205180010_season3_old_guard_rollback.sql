-- Rollback for 20261205180010_season3_old_guard.sql. Refuses a database where any Old Guard grant was written: the
-- grants stay, and dropping the receipts and the pinned cutover would let a re-applied migration snapshot again at
-- another instant. Keep the tables instead (nothing runs them but scripts/old-guard-snapshot.ts).
-- One statement (one transaction), locks taken NOWAIT before the check. Re-runnable.
DO $$
DECLARE
  granted boolean;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM set_config('statement_timeout', '60s', true);
  IF to_regclass('public.old_guard_receipts') IS NULL AND to_regclass('public.old_guard_cutover') IS NULL THEN
    RETURN;
  END IF;
  LOCK TABLE public.users IN ACCESS EXCLUSIVE MODE NOWAIT;
  IF to_regclass('public.old_guard_receipts') IS NOT NULL THEN
    LOCK TABLE public.old_guard_receipts IN ACCESS EXCLUSIVE MODE NOWAIT;
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.old_guard_receipts)' INTO granted;
    IF granted THEN
      RAISE EXCEPTION 'Old Guard was granted on this database: dropping its receipts would allow a second snapshot. Keep the tables.';
    END IF;
  END IF;
  DROP TABLE IF EXISTS public.old_guard_receipts;
  DROP TABLE IF EXISTS public.old_guard_cutover;
END $$;
