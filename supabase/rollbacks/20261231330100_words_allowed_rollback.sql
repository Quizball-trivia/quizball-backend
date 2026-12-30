-- Undoes 20261231330100_words_allowed.sql. The passed words are lost: write them down first.
BEGIN;
DELETE FROM harness.policies WHERE key = 'words.allowed';
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231330100';
  END IF;
END $$;
COMMIT;
