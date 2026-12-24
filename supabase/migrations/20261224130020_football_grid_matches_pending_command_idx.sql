-- migrate:no-transaction
-- Deleting an old command checks this deferred foreign key: without the index, one read of the whole table per row
-- (the clean-up after every server start held its COMMIT for minutes).
CREATE INDEX CONCURRENTLY IF NOT EXISTS football_grid_matches_pending_command_idx
  ON public.football_grid_matches (pending_command_id) WHERE pending_command_id IS NOT NULL;
