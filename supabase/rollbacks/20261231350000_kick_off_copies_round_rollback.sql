-- Undoes 20261231350000_kick_off_copies_round.sql. The way back is the switch (copies.mode = "off"); this is only for taking the table
-- away again, and only once no server with that round runs. Copies that went off stay off: the log (content_changes) says why.
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP TABLE IF EXISTS harness.kick_off_copies;
DELETE FROM harness.policies WHERE key IN ('copies.mode', 'copies.most', 'copies.count_from', 'copies.checks_per_day', 'copies.state');
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231350000';
  END IF;
END $$;
COMMIT;
