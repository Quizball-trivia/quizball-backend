-- Undoes 20261230190000_harness_hurt_days.sql.
BEGIN;
SET LOCAL lock_timeout = '5s';
DELETE FROM harness.policies WHERE key = 'hurt.auto';
DROP TABLE IF EXISTS harness.hurt_days;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261230190000';
  END IF;
END $$;
COMMIT;
