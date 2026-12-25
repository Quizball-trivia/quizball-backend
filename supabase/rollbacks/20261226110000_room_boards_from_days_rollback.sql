-- Undoes 20261226110000_room_boards_from_days.sql and takes the boards of past days out of Darts 501 with friends and
-- online again; the ones a person loaded stay. Turn `rooms.past_days` off first. Matches being played keep their copy.
-- Run this BEFORE an older server is put up, and wait until nothing of it is asked: an older one does not know these
-- boards and would deal them in ranked matches too, and anybody can open an old day with its answers.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DELETE FROM harness.policies WHERE key = 'rooms.past_days';
DELETE FROM harness.quality_readings q USING public.room_pool p, unnest(p.tags) t WHERE p.game = 'darts501' AND t LIKE 'day:%' AND q.game = 'darts501' AND q.shelf = 'room' AND q.item_id = p.game || ':' || p.item_id;
DELETE FROM public.room_pool WHERE game = 'darts501' AND EXISTS (SELECT 1 FROM unnest(tags) t WHERE t LIKE 'day:%');
DELETE FROM harness.past_days WHERE game = 'darts501';
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261226110000';
  END IF;
END $$;
COMMIT;
