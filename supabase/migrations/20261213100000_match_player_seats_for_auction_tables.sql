-- A friendly Auction 2.0 table seats up to ten managers; a finished match writes one row per seat.
ALTER TABLE public.match_players
  DROP CONSTRAINT IF EXISTS match_players_seat_check;

ALTER TABLE public.match_players
  ADD CONSTRAINT match_players_seat_check
  CHECK (seat BETWEEN 1 AND 10);

-- The finishing order of the same table: one place per seat.
ALTER TABLE public.match_players
  DROP CONSTRAINT IF EXISTS match_players_placement_check;

ALTER TABLE public.match_players
  ADD CONSTRAINT match_players_placement_check
  CHECK (placement IS NULL OR placement BETWEEN 1 AND 10);
