-- Undoes 20261230120000_harness_day_reads.sql. First roll the server back: a newer one looks for this table every half hour.
-- Days that were made again stay as they are; scripts/remake-days.ts undo puts them back, and has to run before the server is rolled back.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
DELETE FROM harness.policies WHERE key IN ('days.football-race.judge', 'days.codenames.judge', 'days.draft.judge', 'days.readers.stored', 'days.readers.per_day', 'days.readers.tries');
DROP TABLE IF EXISTS harness.day_reads;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261230120000';
  END IF;
END $$;
COMMIT;
