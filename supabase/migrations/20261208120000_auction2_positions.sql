-- Auction 2.0 exact positions.
--
-- A footballer's position belongs to the player and is the same in every pack:
--
--   football_players.auction_position        the position he is known for (CB, LB, ST, ...)
--   football_players.auction_alt_positions   others he also plays
--
-- Both are optional. A card with no position on file is at home anywhere in
-- its line, so nothing changes for a player until an editor fills these in.
--
-- Additive only.

ALTER TABLE public.football_players
  ADD COLUMN IF NOT EXISTS auction_position text,
  ADD COLUMN IF NOT EXISTS auction_alt_positions text[] NOT NULL DEFAULT '{}';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_football_players_auction_position') THEN
    ALTER TABLE public.football_players
      ADD CONSTRAINT chk_football_players_auction_position
      CHECK (auction_position IS NULL OR auction_position IN ('GK', 'CB', 'LB', 'RB', 'CDM', 'CM', 'CAM', 'LM', 'RM', 'LW', 'RW', 'ST')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_football_players_auction_alt_positions') THEN
    ALTER TABLE public.football_players
      ADD CONSTRAINT chk_football_players_auction_alt_positions
      CHECK (auction_alt_positions <@ ARRAY['GK', 'CB', 'LB', 'RB', 'CDM', 'CM', 'CAM', 'LM', 'RM', 'LW', 'RW', 'ST']::text[]) NOT VALID;
  END IF;
  -- Alternates are "also plays": they only mean something next to a main position.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_football_players_auction_alt_needs_position') THEN
    ALTER TABLE public.football_players
      ADD CONSTRAINT chk_football_players_auction_alt_needs_position
      CHECK (auction_position IS NOT NULL OR auction_alt_positions = '{}') NOT VALID;
  END IF;
END $$;
