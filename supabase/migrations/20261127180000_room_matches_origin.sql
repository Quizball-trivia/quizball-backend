-- Season 3: where a room match came from. 'queue' = started by a matchmaking queue (Quiz Match), so a player's recent
-- queue results (the card's form) survive the purge of the synthetic lobby behind the match (closed lobbies go after
-- 30 days, room_matches.lobby_id is then set to null). Additive and nullable: older matches keep null and are judged by
-- their lobby while it exists.
-- Rollback: supabase/rollback/20261127180000_room_matches_origin_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The column and its NOT VALID check only (catalog changes, no scan): the ACCESS EXCLUSIVE lock is held for an instant.
-- The backfill of older queue matches is its own migration (20261127180005), under row locks only.
ALTER TABLE public.room_matches ADD COLUMN IF NOT EXISTS origin text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_room_matches_origin') THEN
    ALTER TABLE public.room_matches ADD CONSTRAINT chk_room_matches_origin CHECK (origin IS NULL OR origin IN ('queue')) NOT VALID;
  END IF;
END $$;
