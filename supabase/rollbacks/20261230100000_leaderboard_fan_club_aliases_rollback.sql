-- Undoes the two changed rows of 20261230100000_leaderboard_fan_club_aliases.sql: the server from before opens the boards
-- wl-el-mokawloon and wl-bordeaux-b only while a row has them. Roll the server back first; it sees the rows within eleven
-- minutes (Redis and its own copy). The added names stay: players may have saved them, and the old server can read them.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
UPDATE public.leaderboard_club_aliases SET club_id = 'wl-el-mokawloon' WHERE alias = 'el mokawloon';
UPDATE public.leaderboard_club_aliases SET club_id = 'wl-bordeaux-b' WHERE alias = 'bordeaux b';
-- The next release then runs the migration again; it leaves the names that are there and joins the two boards.
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261230100000';
  END IF;
END $$;
COMMIT;
