-- Undoes 20261231360200_since_short_apart.sql. The old note is still there, and servers from before keep writing it.
BEGIN;
SET LOCAL lock_timeout = '5s';
DELETE FROM harness.policies WHERE key IN ('since.short.kick-off', 'since.short.daily-challenges', 'since.short.guess-the-goal');
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231360200';
  END IF;
END $$;
COMMIT;
