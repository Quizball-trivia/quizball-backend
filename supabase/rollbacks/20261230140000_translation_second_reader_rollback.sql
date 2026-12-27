-- Undoes 20261230140000_translation_second_reader.sql. Without the row the agents treat the switch as off.
BEGIN;
SET LOCAL lock_timeout = '5s';
DELETE FROM harness.policies WHERE key = 'classic.second_reader.on';
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261230140000';
  END IF;
END $$;
COMMIT;
