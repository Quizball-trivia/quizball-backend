-- Second reader stored-day translation timeout count index. Alone in its file: CONCURRENTLY cannot run inside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS harness_jobs_second_reader_stored_timeout_idx
  ON harness.jobs (finished_at DESC)
  WHERE kind = 'round_locale_check' AND status = 'failed' AND input ->> 'stored' = 'true' AND error LIKE '%waited 48 hours for a second reader%';
