-- Rollback for 20261205180040_season3_top_fan_modes_months.sql. Refuses once a month was frozen (its marker and roster
-- record which activations and modes decided it) or once any activation has a recorded mode. Re-runnable.
DO $$
DECLARE
  frozen boolean := false;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM set_config('statement_timeout', '60s', true);
  IF to_regclass('public.top_fan_months') IS NOT NULL THEN
    LOCK TABLE public.top_fan_months IN ACCESS EXCLUSIVE MODE NOWAIT;
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.top_fan_months)' INTO frozen;
    IF frozen THEN
      RAISE EXCEPTION 'Top Fan months were frozen on this database (top_fan_months). Keep the table and the modes.';
    END IF;
    DROP TABLE public.top_fan_months;
  END IF;
  IF to_regclass('public.top_fan_games') IS NOT NULL THEN
    LOCK TABLE public.top_fan_games IN ACCESS EXCLUSIVE MODE NOWAIT;
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'top_fan_games' AND column_name = 'mode') THEN
      EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.top_fan_games WHERE mode IS NOT NULL)' INTO frozen;
      IF frozen THEN
        RAISE EXCEPTION 'Top Fan activations have recorded modes (top_fan_games.mode). Keep the column.';
      END IF;
    END IF;
    ALTER TABLE public.top_fan_games DROP CONSTRAINT IF EXISTS chk_top_fan_games_mode;
    ALTER TABLE public.top_fan_games DROP COLUMN IF EXISTS mode;
  END IF;
END $$;
