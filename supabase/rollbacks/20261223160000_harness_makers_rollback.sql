-- Undo of 20261223160000_harness_makers.sql. Only after a server without the Live map page is running.
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP TABLE IF EXISTS harness.maker_runs;
DROP TABLE IF EXISTS harness.makers;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261223160000';
  END IF;
END $$;
COMMIT;
