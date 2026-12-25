-- Undoes 20261226100000_duel_rounds_from_days.sql and takes the rounds of past days out of friend duels again; the ones
-- a person loaded stay. Turn `duels.past_days` off first. Run this BEFORE an older server is put up: that one counts
-- every round of the pool, switched off or not, as taken when it makes a new day. Matches being played keep their copy.
-- The columns and the table of days stay: the server that still runs reads them, and an older one does not look at them.
-- Run this BEFORE an older server is put up, and wait until nothing of it is asked: an older one does not know these
-- rounds and would deal them in ranked matches too, and anybody can open an old day with its answers.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DELETE FROM harness.policies WHERE key = 'duels.past_days';
DELETE FROM harness.quality_readings q USING public.duel_pool p WHERE p.day_part IS NOT NULL AND q.game = 'duels' AND q.shelf = 'duel' AND q.item_id = p.game || ':' || p.item_id;
DELETE FROM public.duel_pool WHERE day_part IS NOT NULL;
DELETE FROM harness.past_days WHERE game IN ('pistas', 'buscaminas', 'minuto', 'ultimo');
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261226100000';
  END IF;
END $$;
COMMIT;
