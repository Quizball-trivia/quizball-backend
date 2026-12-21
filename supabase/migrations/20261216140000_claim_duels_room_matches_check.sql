-- Countdown and Career Path duels: two room games (friend rooms and the online queue). Their content is the published
-- daily questions, so room_pool's check is untouched. Added NOT VALID first; validated and swapped in the next files,
-- one table per migration.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_room_matches_game_v12' AND conrelid = 'public.room_matches'::regclass) THEN
    ALTER TABLE public.room_matches ADD CONSTRAINT chk_room_matches_game_v12 CHECK (game IN ('aproximado', 'shared_player', 'name_chain', 'tenable', 'football_race', 'codenames', 'dato_falso', 'conexiones', 'darts501', 'zone_match', 'draft', 'minuto', 'buscaminas', 'pistas', 'ultimo', 'countdown', 'career_path')) NOT VALID;
  END IF;
END $$;
