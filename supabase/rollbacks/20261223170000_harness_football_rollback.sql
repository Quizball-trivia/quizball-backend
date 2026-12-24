-- Undo of 20261223170000_harness_football.sql. Only after a server without the Live map page is running.
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP TABLE IF EXISTS harness.answer_checks;
DROP TABLE IF EXISTS harness.football_copy;
DROP TABLE IF EXISTS harness.football_fixes;
DROP TABLE IF EXISTS harness.football_checks;
DROP TABLE IF EXISTS harness.football_fault_days;
DROP TABLE IF EXISTS harness.football_faults;
DROP TABLE IF EXISTS harness.football_names;
DROP TABLE IF EXISTS harness.football_clubs;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261223170000';
  END IF;
END $$;
COMMIT;
