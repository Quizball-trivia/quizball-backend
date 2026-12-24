-- migrate:no-transaction
-- The every-second poll for rematch offers that ran out.
CREATE INDEX CONCURRENTLY IF NOT EXISTS football_grid_series_rematch_due_idx
  ON public.football_grid_series (rematch_expires_at, id) WHERE status = 'rematch_pending';
