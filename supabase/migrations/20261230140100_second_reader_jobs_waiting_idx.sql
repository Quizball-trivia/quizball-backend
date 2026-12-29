-- Second reader waiting queue & timeout sweep index. Alone in its file: CONCURRENTLY cannot run inside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS harness_jobs_second_reader_waiting_idx
  ON harness.jobs (kind, created_at)
  WHERE status IN ('queued', 'running') AND result ? 'waiting_since';
