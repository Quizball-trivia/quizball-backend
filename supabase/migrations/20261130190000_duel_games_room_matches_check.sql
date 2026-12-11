-- Season 3: the four "duel" games (What Minute?, Minesweeper, Clues, Último) get ranked tables on the room runtime
-- (online queue only; no friend lobby of them exists, so the lobbies check is untouched; their content stays in
-- duel_pool, so room_pool's check is untouched too). Added NOT VALID first; validated and swapped in the next files.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_room_matches_game_v11' AND conrelid = 'public.room_matches'::regclass) THEN
    ALTER TABLE public.room_matches ADD CONSTRAINT chk_room_matches_game_v11 CHECK (game IN ('aproximado', 'shared_player', 'name_chain', 'tenable', 'football_race', 'codenames', 'dato_falso', 'conexiones', 'darts501', 'zone_match', 'draft', 'minuto', 'buscaminas', 'pistas', 'ultimo')) NOT VALID;
  END IF;
END $$;
