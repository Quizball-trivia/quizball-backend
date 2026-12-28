-- The jobs of the last look (20261228140000). As in 20261228110000: the rule only gets wider, and 20261228140300 validates it.
SET LOCAL lock_timeout = '2s';

DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
BEGIN
  IF kinds IS NULL THEN RAISE EXCEPTION 'harness.jobs is missing its kind rule'; END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK ((%s) OR kind = ''goal_look'') NOT VALID', kinds);
END $$;
