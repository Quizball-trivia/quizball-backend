-- One live check job per checker and round (harness.content-care.ts). Only statement in its file: built without blocking the queue.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS harness_jobs_one_live_per_content_round ON harness.jobs (content_round_id, agent_slug)
  WHERE content_round_id IS NOT NULL AND status IN ('queued', 'running');
