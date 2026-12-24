-- migrate:no-transaction
-- The every-second deadline polls filter on phase; football_grid_matches_deadline_idx is partial on status, so they
-- could not use it and read the whole table (212,000 rows for about ten open matches).
CREATE INDEX CONCURRENTLY IF NOT EXISTS football_grid_matches_open_deadline_idx
  ON public.football_grid_matches (phase_deadline_at, match_id) WHERE phase <> 'terminal';
