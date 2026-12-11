-- Season 3 season close: whether a Tic Tac Toe queue series was evaluated for the rank layer when it started
-- (football-grid.rank.ts). With rank_season_id: pinned (rated in that season) / evaluated, no season (unrated, whatever
-- is open when it ends) / never evaluated (started before this column or with the switch off: today's rule at
-- settlement). Nullable, no default: metadata-only, a brief lock.
-- Rollback: supabase/rollback/20261205170050_football_grid_series_rank_evaluated_rollback.sql
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE public.football_grid_series ADD COLUMN IF NOT EXISTS rank_evaluated_at timestamptz;
