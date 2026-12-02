SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

-- The validated check that allows the four duel games replaces the old one and takes its name (metadata only).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_room_matches_game_v11' AND conrelid = 'public.room_matches'::regclass) THEN
    ALTER TABLE public.room_matches DROP CONSTRAINT IF EXISTS chk_room_matches_game;
    ALTER TABLE public.room_matches RENAME CONSTRAINT chk_room_matches_game_v11 TO chk_room_matches_game;
  END IF;
END $$;
