-- Second reader Play-page day-round timeout count index. Alone in its file: CONCURRENTLY cannot run inside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS harness_day_rounds_second_reader_timeout_idx
  ON harness.day_rounds (updated_at DESC)
  WHERE status = 'dropped' AND note LIKE '%waited 48 hours for a second reader%';
