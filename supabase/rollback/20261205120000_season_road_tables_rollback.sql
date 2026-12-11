-- Rollback for 20261205120000_season_road_tables.sql. Refuses a database where any Road reward was handed over: the
-- coins, helplines, items and badges granted stay, and dropping the receipts would let a re-applied migration and the
-- back-credit pay those levels again. Roll back the application instead (SEASON3_ROAD_ENABLED off) and keep the tables.
-- One statement (one transaction): users and the three tables are locked (NOWAIT) before the check, so no grant can
-- commit in between and the rollback never waits in a lock queue behind a finish or a Road read.
-- Re-runnable: a second run finds no tables and does nothing.
DO $$
DECLARE
  present text;
  granted boolean;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM set_config('statement_timeout', '60s', true);
  SELECT string_agg(format('public.%I', t), ', ') INTO present
  FROM unnest(ARRAY['road_reward_receipts', 'season_road_progress', 'season_xp_ledger']) AS t
  WHERE to_regclass('public.' || t) IS NOT NULL;
  IF present IS NULL THEN
    RETURN;
  END IF;
  -- NOWAIT, users first: dropping the tables drops their foreign-key triggers on users (their only referenced table),
  -- and a finish holds a users row before it writes the Road tables. Anyone in the way aborts the rollback at once
  -- (retry when quiet).
  LOCK TABLE public.users IN ACCESS EXCLUSIVE MODE NOWAIT;
  EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE NOWAIT', present);
  IF to_regclass('public.road_reward_receipts') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.road_reward_receipts WHERE granted_at IS NOT NULL)' INTO granted;
    IF granted THEN
      RAISE EXCEPTION 'Season Road rewards were granted on this database: dropping their receipts would pay them twice. Switch SEASON3_ROAD_ENABLED off and keep the tables.';
    END IF;
  END IF;
  DROP TABLE IF EXISTS public.road_reward_receipts;
  DROP TABLE IF EXISTS public.season_road_progress;
  DROP TABLE IF EXISTS public.season_xp_ledger;
END $$;
