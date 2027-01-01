-- Undo of 20270102110000. First the website to a release that brings its own practice questions, then the backend, then this file. The
-- sets stay in the private file they were loaded from.
BEGIN;
SET LOCAL lock_timeout = '2s';
DROP TABLE IF EXISTS public.practice_sets;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20270102110000';
  END IF;
END $$;
COMMIT;
