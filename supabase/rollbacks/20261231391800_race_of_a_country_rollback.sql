-- Undo of 20261231391800 and 20261231391900, only for a release that was never switched on: the backend first goes to one that does not
-- ask for the column. It refuses while a country's day was played: such a run would count as one of the world's day.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.football_race_runs WHERE market <> '') THEN RAISE EXCEPTION 'Runs of a country''s day exist: keep this column'; END IF;
END $$;
DELETE FROM public.daily_country_days WHERE game = 'football-race' AND day > (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date;
DELETE FROM harness.policies WHERE key = 'local-content.game.football-race.on' AND value = 'false';
ALTER TABLE public.football_race_runs DROP COLUMN IF EXISTS market;
