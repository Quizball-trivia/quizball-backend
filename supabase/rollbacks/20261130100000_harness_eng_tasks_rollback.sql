-- The tasks exist nowhere else: the table is kept under another name before it is dropped, so a task written for
-- the engineers is not lost by taking the feature back. Applying the migration again starts an empty list; the
-- kept rows are read by hand.
DO $$
BEGIN
  -- The table is looked at only once it is known to exist, so running this twice is not an error.
  IF to_regclass('harness.eng_tasks') IS NOT NULL THEN
    -- Nothing is written between the copy and the drop: the lock is held until this rollback's transaction ends.
    LOCK TABLE harness.eng_tasks IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM harness.eng_tasks) THEN
      IF to_regclass('harness.eng_tasks_kept') IS NULL THEN
        CREATE TABLE harness.eng_tasks_kept AS SELECT * FROM harness.eng_tasks;
        ALTER TABLE harness.eng_tasks_kept ENABLE ROW LEVEL SECURITY;
      ELSE
        INSERT INTO harness.eng_tasks_kept SELECT t.* FROM harness.eng_tasks t
         WHERE NOT EXISTS (SELECT 1 FROM harness.eng_tasks_kept k WHERE k.id = t.id);
      END IF;
    END IF;
  END IF;
END $$;

DROP TABLE IF EXISTS harness.eng_tasks;
DROP SEQUENCE IF EXISTS harness.eng_task_number;

NOTIFY pgrst, 'reload schema';
