-- The check jobs of a round. Only statement in its file: built without blocking the queue.
CREATE INDEX CONCURRENTLY IF NOT EXISTS harness_jobs_content_round ON harness.jobs (content_round_id) WHERE content_round_id IS NOT NULL;
