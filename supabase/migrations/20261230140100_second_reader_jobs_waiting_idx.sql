-- Second reader waiting queue & timeout sweep index. A small HQ table: built inside the transaction, so no setting of the connection is touched.
CREATE INDEX IF NOT EXISTS harness_jobs_second_reader_waiting_idx
  ON harness.jobs (kind, created_at)
  WHERE status IN ('queued', 'running') AND result ? 'waiting_since';
