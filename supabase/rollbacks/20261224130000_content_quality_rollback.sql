-- Undo of 20261224130000_content_quality.sql. Only after a server without the quality gate is running.
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP TABLE IF EXISTS public.content_quality;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261224130000';
  END IF;
END $$;
COMMIT;
