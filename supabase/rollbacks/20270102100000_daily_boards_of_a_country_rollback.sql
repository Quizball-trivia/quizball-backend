-- Undo of 20270102100000. First local-content.game.grid-daily.on = false, then the backend to the release before (this one asks for
-- the column and the view with every run and every match), and only then this file. It refuses while a country's day was played:
-- without the column such a run would count as one on the world's board.
-- All or nothing, also by hand; run a second time it changes nothing. The release runner then knows that the migrations are to be run again.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
DO $$
DECLARE played boolean;
BEGIN
  -- (Without the column nothing of it is left to keep.)
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'grid_daily_runs' AND column_name = 'market') THEN
    EXECUTE $q$SELECT EXISTS (SELECT 1 FROM public.grid_daily_runs WHERE market <> '')$q$ INTO played;
    IF played THEN RAISE EXCEPTION 'Runs of a country''s day exist: keep this column'; END IF;
  END IF;
END $$;
DROP VIEW IF EXISTS public.grid_daily_boards;
ALTER TABLE public.grid_daily_runs DROP COLUMN IF EXISTS market;
CREATE OR REPLACE FUNCTION public.daily_country_day_stays() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  today date := (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date;
BEGIN
  IF OLD.day <= today AND (TG_OP = 'DELETE'
      OR (NEW.game, NEW.market, NEW.day, NEW.number, NEW.content_version, NEW.content) IS DISTINCT FROM (OLD.game, OLD.market, OLD.day, OLD.number, OLD.content_version, OLD.content)) THEN
    RAISE EXCEPTION 'The day % of % for % has opened and stays as it is; take it out instead', OLD.day, OLD.game, OLD.market;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20270102100000', '20270102100100');
  END IF;
END $$;
COMMIT;
