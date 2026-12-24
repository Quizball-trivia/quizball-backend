-- migrate:no-transaction
-- A series' own games: read when its next board is chosen, and by the foreign key when a series is deleted.
CREATE INDEX CONCURRENTLY IF NOT EXISTS football_grid_matches_series_idx
  ON public.football_grid_matches (series_id) WHERE series_id IS NOT NULL;
