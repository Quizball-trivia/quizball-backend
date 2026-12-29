-- Second reader stored-day translation timeout count index. A small HQ table: built inside the transaction, so no setting of the connection is touched.
CREATE INDEX IF NOT EXISTS harness_jobs_second_reader_stored_timeout_idx
  ON harness.jobs (finished_at DESC)
  WHERE kind = 'round_locale_check' AND status = 'failed' AND input ->> 'stored' = 'true' AND error LIKE '%waited 48 hours for a second reader%';
