-- Season 3: marks queue matches from before room_matches.origin existed (20261127180000), while their ranked lobby
-- still says so (zone matches only: few rows). Its own transaction, after the column's: an UPDATE takes row locks and
-- ROW EXCLUSIVE, so room-match reads and other writes go on meanwhile.
-- Rollback: supabase/rollback/20261127180005_room_matches_origin_backfill_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

UPDATE public.room_matches m SET origin = 'queue'
FROM public.lobbies l
WHERE l.id = m.lobby_id AND m.origin IS NULL AND m.game = 'zone_match' AND l.mode = 'ranked';
