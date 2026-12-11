-- Rollback for 20261205180020_season3_top_fan_games.sql. Refuses once any Top Fan month was frozen: the activations
-- are what decided those months, and a re-applied migration without them would freeze nothing new but could not
-- explain the old ones. Re-runnable: a second run finds no table and does nothing.
DO $$
DECLARE
  frozen boolean := false;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM set_config('statement_timeout', '60s', true);
  IF to_regclass('public.top_fan_games') IS NULL THEN
    RETURN;
  END IF;
  LOCK TABLE public.top_fan_games IN ACCESS EXCLUSIVE MODE NOWAIT;
  IF to_regclass('public.top_fan_groups') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.top_fan_groups)' INTO frozen;
  END IF;
  IF frozen THEN
    RAISE EXCEPTION 'Top Fan months were frozen on this database from these activations. Keep the table.';
  END IF;
  DROP TABLE public.top_fan_games;
END $$;
