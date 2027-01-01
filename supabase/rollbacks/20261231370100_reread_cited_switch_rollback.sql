-- Undoes 20261231370100_reread_cited_switch.sql. The way back is the switch itself: without its row it is off too.
BEGIN;
SET LOCAL lock_timeout = '5s';
DELETE FROM harness.policies WHERE key = 'classic.rereads_cited.on';
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231370100';
  END IF;
END $$;
COMMIT;
