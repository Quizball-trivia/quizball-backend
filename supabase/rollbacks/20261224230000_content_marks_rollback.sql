-- Undo of 20261224230000_content_marks.
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP TABLE IF EXISTS harness.content_marks;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261224230000';
  END IF;
END $$;
COMMIT;
