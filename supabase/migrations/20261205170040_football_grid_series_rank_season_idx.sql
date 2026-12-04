-- The season close's drain: the pinned series of one season. Own file: CREATE INDEX CONCURRENTLY is its only statement.
-- Rollback: supabase/rollback/20261205170040_football_grid_series_rank_season_idx_rollback.sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_football_grid_series_rank_season ON public.football_grid_series (rank_season_id) WHERE rank_season_id IS NOT NULL;
