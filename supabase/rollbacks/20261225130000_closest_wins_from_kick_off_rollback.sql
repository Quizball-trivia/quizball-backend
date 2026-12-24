-- Undoes 20261225130000_closest_wins_from_kick_off.sql and takes Kick Off's questions out of Closest Wins again. The
-- ones a person loaded stay: see that there are enough of every level (3 easy, 4 medium, 3 hard a match) before.
-- Run this FIRST, wait a quarter of an hour for the matches being played, and only then put an older server up: it
-- cannot read a match with one of the new kinds of question.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DELETE FROM harness.policies WHERE key = 'closest_wins.kick_off';
UPDATE public.room_pool SET enabled = false, tags = ARRAY['kick-off', 'left'], updated_at = now() WHERE game = 'aproximado' AND enabled AND tags @> ARRAY['kick-off'];
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261225130000';
  END IF;
END $$;
COMMIT;
