-- migrate:no-transaction
-- Matches keep reading and writing meanwhile. Already checked (staging): nothing to do.
ALTER TABLE public.match_players VALIDATE CONSTRAINT match_players_placement_check;
