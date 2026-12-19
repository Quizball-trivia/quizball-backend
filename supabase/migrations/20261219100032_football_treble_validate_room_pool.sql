SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

ALTER TABLE public.room_pool VALIDATE CONSTRAINT chk_room_pool_game_v11;
