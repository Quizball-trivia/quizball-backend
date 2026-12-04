-- Rollback of 20261205170040_football_grid_series_rank_season_idx.sql. Not needed when 20261205170030's rollback
-- runs: dropping the column drops this index with it. Run this only to remove the index on its own; running it before
-- a 170030 rollback that then refuses would leave the pinned column without its index.
DROP INDEX CONCURRENTLY IF EXISTS public.idx_football_grid_series_rank_season;
