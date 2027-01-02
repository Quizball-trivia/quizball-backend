-- Undo of 20270102100500, only for a release that was never switched on: without it a run of a country's day loses its pairs when the
-- world's day is changed. The function that keeps opened days goes back to 20270102100000.
-- All or nothing, also by hand; run a second time it changes nothing. The release runner then knows that the migrations are to be run again.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
DO $$
DECLARE played boolean;
BEGIN
  -- (Without the column nothing of it is left to keep.)
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'shared_player_runs' AND column_name = 'market') THEN
    EXECUTE $q$SELECT EXISTS (SELECT 1 FROM public.shared_player_runs WHERE market <> '')$q$ INTO played;
    IF played THEN RAISE EXCEPTION 'Runs of a country''s day exist: keep this'; END IF;
  END IF;
END $$;
DROP TRIGGER IF EXISTS shared_player_day_kept_beside ON public.shared_player_days;
DROP FUNCTION IF EXISTS public.shared_player_day_kept_beside();
CREATE OR REPLACE FUNCTION public.daily_country_day_stays() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  begun boolean := OLD.day <= (clock_timestamp() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date;
BEGIN
  IF TG_OP = 'DELETE' AND OLD.content ? 'reserved' THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.game, NEW.market, NEW.day, NEW.number, NEW.content_version, NEW.content) IS NOT DISTINCT FROM (OLD.game, OLD.market, OLD.day, OLD.number, OLD.content_version, OLD.content) THEN RETURN NEW; END IF;
  -- The runs of 'grid-daily' stand in public.grid_daily_runs, and so in every game with countries' days.
  IF NOT begun THEN EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE market = $1 AND day = $2)', replace(OLD.game, '-', '_') || '_runs') INTO begun USING OLD.market, OLD.day; END IF;
  IF begun THEN RAISE EXCEPTION 'The day % of % for % has opened and stays as it is; take it out instead', OLD.day, OLD.game, OLD.market; END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20270102100500');
  END IF;
END $$;
COMMIT;
