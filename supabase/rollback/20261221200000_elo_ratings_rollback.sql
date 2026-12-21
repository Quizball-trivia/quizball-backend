-- Undoes Elo itself. To undo only the renumbering (staging had Elo under 20261220140000 already), run nothing.
-- To apply Elo again later, delete this file's version from supabase_migrations.schema_migrations too.
-- Run after 20261221200050_elo_ratings_backfill_rollback.sql, with the code from before Elo deployed and no rated match running.
SET LOCAL lock_timeout = '3s';
DROP TABLE IF EXISTS public.rank_head_starts;
ALTER TABLE public.football_grid_series DROP COLUMN IF EXISTS rank_seats;
ALTER TABLE public.rating_changes DROP COLUMN IF EXISTS place;
-- (The source constraint keeps 'auction': admissions of that source may exist.)
