-- Rollback of 20261205170040_football_grid_series_rank_season_idx.sql (run before 20261205170030's rollback).
DROP INDEX CONCURRENTLY IF EXISTS public.idx_football_grid_series_rank_season;
