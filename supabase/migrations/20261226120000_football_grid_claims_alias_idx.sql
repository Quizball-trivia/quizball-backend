-- migrate:no-transaction
-- Taking away an unfinished answer list checks this foreign key for each of its spellings: without the index, one read
-- of all claims per spelling, and a list has hundreds of thousands.
CREATE INDEX CONCURRENTLY IF NOT EXISTS football_grid_claims_accepted_alias_idx
  ON public.football_grid_claims (accepted_judge_alias_id) WHERE accepted_judge_alias_id IS NOT NULL;
