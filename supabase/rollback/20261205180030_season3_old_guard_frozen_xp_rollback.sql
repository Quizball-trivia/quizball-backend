-- Rollback for 20261205180030_season3_old_guard_frozen_xp.sql. Refuses once the cutover was frozen: those balances
-- cannot be read again (admin edits and later play move users.total_xp). Re-runnable.
DO $$
DECLARE
  frozen boolean;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM set_config('statement_timeout', '60s', true);
  IF to_regclass('public.old_guard_frozen_xp') IS NULL THEN
    RETURN;
  END IF;
  -- Dropping the table drops its foreign-key triggers on users.
  LOCK TABLE public.users IN ACCESS EXCLUSIVE MODE NOWAIT;
  LOCK TABLE public.old_guard_frozen_xp IN ACCESS EXCLUSIVE MODE NOWAIT;
  EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.old_guard_frozen_xp)' INTO frozen;
  IF frozen THEN
    RAISE EXCEPTION 'Legacy XP was frozen at the cutover on this database: it cannot be rebuilt. Keep the table.';
  END IF;
  DROP TABLE public.old_guard_frozen_xp;
END $$;
