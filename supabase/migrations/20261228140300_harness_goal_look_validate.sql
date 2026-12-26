-- The rules widened NOT VALID by 20261228140000 and 20261228140100: checked here without blocking writes.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

-- A build that broke off leaves an index that holds nobody back.
DO $$ BEGIN
  IF NOT coalesce((SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('harness.harness_goal_boards_one_open')), false) THEN
    RAISE EXCEPTION 'harness_goal_boards_one_open is not whole; drop it and run 20261228140200 again';
  END IF;
END $$;
ALTER TABLE harness.goal_boards VALIDATE CONSTRAINT goal_boards_state_check;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
