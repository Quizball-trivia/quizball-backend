-- Undoes 20261231390500_local_today.sql, before the rollback of 20261231390400. A server that still asks answers 0 for every game.
BEGIN;
SET LOCAL lock_timeout = '2s';
DROP FUNCTION harness.local_today(uuid, jsonb), harness.local_open_now(text);
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231390500';
  END IF;
END $$;
COMMIT;
