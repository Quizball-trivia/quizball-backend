-- migrate:no-transaction
-- HQ counts the AI checks of the last days by time alone; the other indexes start with the outcome, the player or the match.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_football_grid_live_checks_started
  ON public.football_grid_live_checks (started_at);
