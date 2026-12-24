-- Undo of 20261223180000_harness_refused.sql. Only after a server without the Live map page is running.
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP TABLE IF EXISTS harness.refused_answers;
DROP TABLE IF EXISTS harness.refused_days;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261223180000';
  END IF;
END $$;
COMMIT;
