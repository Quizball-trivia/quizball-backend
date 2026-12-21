-- Season 3 season close: a ranked Tic Tac Toe series pins its rank season when it starts (football-grid.rank.ts), so a
-- series still running when a season closes settles in the season it started in, and the close waits for it. Nullable,
-- no default: metadata-only, a brief lock. NULL = not a rated series, or one started before this column (settled as
-- before: the season open at settlement). No foreign key (its validation would scan the table under the lock); the
-- writer only stores the id of the share-locked open season.
-- Rollback: supabase/rollback/20261205170030_football_grid_series_rank_season_rollback.sql
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE public.football_grid_series ADD COLUMN IF NOT EXISTS rank_season_id integer;
