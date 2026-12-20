-- One live writer job per request (harness.content-writer.ts). Only statement in its file: built without blocking the queue.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS harness_jobs_one_live_per_write_request ON harness.jobs (write_request_id)
  WHERE write_request_id IS NOT NULL AND status IN ('queued', 'running');
