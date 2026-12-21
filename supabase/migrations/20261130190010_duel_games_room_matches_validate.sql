SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

ALTER TABLE public.room_matches VALIDATE CONSTRAINT chk_room_matches_game_v11;
