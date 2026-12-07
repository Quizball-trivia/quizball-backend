-- Rollback for 20261206180000_auction2_ratings_categories.sql.
-- Drops every manual rating and every category: export them first if they matter.
DROP TABLE IF EXISTS public.auction_categories;

ALTER TABLE public.player_season_snapshots
  DROP CONSTRAINT IF EXISTS chk_player_season_snapshots_rating,
  DROP CONSTRAINT IF EXISTS chk_player_season_snapshots_rating_source,
  DROP COLUMN IF EXISTS rating,
  DROP COLUMN IF EXISTS rating_source;

ALTER TABLE public.football_players
  DROP CONSTRAINT IF EXISTS chk_football_players_auction_rating,
  DROP CONSTRAINT IF EXISTS chk_football_players_auction_rating_source,
  DROP COLUMN IF EXISTS auction_rating,
  DROP COLUMN IF EXISTS auction_rating_source;
