SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

ALTER TABLE public.lobbies VALIDATE CONSTRAINT lobbies_room_game_check_v11;
