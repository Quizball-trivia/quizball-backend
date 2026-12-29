-- Second reader set-aside list & item timeout count index. A small HQ table: built inside the transaction, so no setting of the connection is touched.
CREATE INDEX IF NOT EXISTS harness_items_second_reader_aside_idx
  ON harness.items ((last_issues -> 0 ->> 'code'), updated_at DESC)
  WHERE stage = 'rejected' AND (last_issues -> 0 ->> 'code') IN ('second-reader', 'second-reader-timeout');
