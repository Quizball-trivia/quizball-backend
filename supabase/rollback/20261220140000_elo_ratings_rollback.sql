-- Run after 20261220140050_elo_ratings_backfill_rollback.sql, with the code from before Elo deployed and no rated match running.
SET LOCAL lock_timeout = '3s';
DROP TABLE IF EXISTS public.rank_head_starts;
ALTER TABLE public.football_grid_series DROP COLUMN IF EXISTS rank_seats;
ALTER TABLE public.rating_changes DROP COLUMN IF EXISTS place;
-- (The source constraint keeps 'auction': admissions of that source may exist.)
