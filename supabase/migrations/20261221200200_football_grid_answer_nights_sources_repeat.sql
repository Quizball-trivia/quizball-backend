-- Same change as 20261220140000_football_grid_answer_nights_sources. Staging ran the Elo schema under that version
-- first, so the runner skips the original there; where it did run (production) this is a no-op.
-- Rollback: supabase/rollback/20261221200200_football_grid_answer_nights_sources_repeat_rollback.sql
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.football_grid_answer_nights
  ADD COLUMN IF NOT EXISTS sources jsonb
  CHECK (sources IS NULL OR (jsonb_typeof(sources) = 'object' AND pg_column_size(sources) <= 2000));
