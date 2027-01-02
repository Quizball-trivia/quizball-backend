-- Undo of 20270102100400. What was written down stays: without it a season that was played under another word would be added up wrongly.
-- All or nothing, also by hand; run a second time it changes nothing. The release runner then knows that the migrations are to be run again.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
DROP TRIGGER IF EXISTS cup_word_of_a_season ON harness.policies;
DROP FUNCTION IF EXISTS harness.cup_word_of_a_season();
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20270102100400');
  END IF;
END $$;
COMMIT;
