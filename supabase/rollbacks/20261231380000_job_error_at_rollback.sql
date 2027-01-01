-- Undoes 20261231380000_job_error_at.sql. Only once no server that reads the column runs: without it HQ cannot read what waits.
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP TRIGGER IF EXISTS harness_job_error_at ON harness.jobs;
DROP FUNCTION IF EXISTS harness.note_job_error();
ALTER TABLE harness.jobs DROP COLUMN IF EXISTS error_at;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231380000';
  END IF;
END $$;
COMMIT;
