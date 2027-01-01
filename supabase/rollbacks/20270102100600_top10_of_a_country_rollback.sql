-- Undo of 20270102100600 and 20270102100700, only for a release that was never switched on: the backend first goes to one that does not
-- ask for the column. It refuses while a country's day was played: such a run would count as one of the world's day.
-- All or nothing, also by hand; run a second time it changes nothing. The release runner then knows that the migrations are to be run again.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
DO $$
DECLARE played boolean;
BEGIN
  -- (Without the column nothing of it is left to keep.)
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'tenable_runs' AND column_name = 'market') THEN
    EXECUTE $q$SELECT EXISTS (SELECT 1 FROM public.tenable_runs WHERE market <> '')$q$ INTO played;
    IF played THEN RAISE EXCEPTION 'Runs of a country''s day exist: keep this column'; END IF;
  END IF;
END $$;
-- Lists of days nobody saw go back to those that wait.
DELETE FROM public.tenable_content_ledger l USING public.daily_country_days d
 WHERE l.side = 'day' AND l.day IS NULL AND d.game = 'tenable' AND d.day > (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date AND l.topic_key = d.content->>'topicKey';
DELETE FROM public.daily_country_days WHERE game = 'tenable' AND day > (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date;
DELETE FROM harness.policies WHERE key = 'local-content.game.tenable.on' AND value = 'false';
ALTER TABLE public.tenable_runs DROP COLUMN IF EXISTS market;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20270102100600', '20270102100700');
  END IF;
END $$;
COMMIT;
