-- Rollback for 20261205180000_season3_top_fan.sql. Refuses a database where any Top Fan title was granted: the grants
-- (and the stadium that depends on them) stay, and dropping the receipts would let a re-applied migration and the
-- writer grant those months again. Keep the tables instead (nothing runs them but scripts/top-fan-month.ts).
-- One statement (one transaction): users and both tables are locked (NOWAIT) before the check, so no grant can commit
-- in between. Re-runnable: a second run finds no tables and does nothing.
DO $$
DECLARE
  granted boolean;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM set_config('statement_timeout', '60s', true);
  IF to_regclass('public.top_fan_awards') IS NULL AND to_regclass('public.top_fan_groups') IS NULL THEN
    RETURN;
  END IF;
  -- Dropping top_fan_awards drops its foreign-key triggers on users; a grant holds a users row before it writes here.
  LOCK TABLE public.users IN ACCESS EXCLUSIVE MODE NOWAIT;
  IF to_regclass('public.top_fan_awards') IS NOT NULL THEN
    LOCK TABLE public.top_fan_awards IN ACCESS EXCLUSIVE MODE NOWAIT;
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.top_fan_awards WHERE granted_at IS NOT NULL)' INTO granted;
    IF granted THEN
      RAISE EXCEPTION 'Top Fan titles were granted on this database: dropping their receipts would grant them twice. Keep the tables.';
    END IF;
  END IF;
  DROP TABLE IF EXISTS public.top_fan_awards;
  DROP TABLE IF EXISTS public.top_fan_groups;
END $$;
