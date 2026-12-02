-- Season 3: where a room match came from. 'queue' = started by a matchmaking queue (Quiz Match), so a player's recent
-- queue results (the card's form) survive the purge of the synthetic lobby behind the match (closed lobbies go after
-- 30 days, room_matches.lobby_id is then set to null). Additive and nullable: older matches keep null and are judged by
-- their lobby while it exists.
-- Rollback: supabase/rollback/20261127180000_room_matches_origin_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.room_matches ADD COLUMN IF NOT EXISTS origin text;

-- Queue matches from before the column, while their ranked lobby still says so (zone matches only: few rows).
UPDATE public.room_matches m SET origin = 'queue'
FROM public.lobbies l
WHERE l.id = m.lobby_id AND m.origin IS NULL AND m.game = 'zone_match' AND l.mode = 'ranked';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_room_matches_origin') THEN
    ALTER TABLE public.room_matches ADD CONSTRAINT chk_room_matches_origin CHECK (origin IS NULL OR origin IN ('queue')) NOT VALID;
  END IF;
END $$;
