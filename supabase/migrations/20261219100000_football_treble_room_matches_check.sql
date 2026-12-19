-- Football Treble joins the room games (friend rooms and the online table): room_matches, lobbies and room_pool (its
-- footballer roster). One table per migration: added NOT VALID here, validated and swapped in the next files.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_room_matches_game_v13' AND conrelid = 'public.room_matches'::regclass) THEN
    ALTER TABLE public.room_matches ADD CONSTRAINT chk_room_matches_game_v13 CHECK (game IN ('aproximado', 'shared_player', 'name_chain', 'tenable', 'football_race', 'codenames', 'dato_falso', 'conexiones', 'darts501', 'zone_match', 'draft', 'minuto', 'buscaminas', 'pistas', 'ultimo', 'countdown', 'career_path', 'football_treble')) NOT VALID;
  END IF;
END $$;
