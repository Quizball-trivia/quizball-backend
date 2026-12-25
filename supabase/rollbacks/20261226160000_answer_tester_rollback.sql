-- Undoes 20261226160000_answer_tester.sql (and its validation). Roll the server back first. The record of what was added
-- goes with it: undo unwanted answers in HQ before this.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DELETE FROM harness.jobs WHERE kind = 'answer_hunt';
DROP FUNCTION IF EXISTS harness.answer_hunt_done(uuid, uuid, uuid, jsonb);
DROP TABLE IF EXISTS harness.answer_finds;
DROP TABLE IF EXISTS harness.answer_hunts;
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  kinds := replace(replace(kinds, ' OR (kind = ''answer_hunt''::text)', ''), ', ''answer_hunt''::text', '');
  target := replace(target, ' OR ((kind = ''answer_hunt''::text) AND (input ? ''hunt''::text))', '');
  IF kinds IS NULL OR target IS NULL OR position('answer_hunt' IN kinds || target) > 0 THEN
    RAISE EXCEPTION 'harness.jobs rules changed shape; put them back by hand before this rollback';
  END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK (%s) NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK (%s) NOT VALID', target);
END $$;
DELETE FROM harness.policies WHERE key IN ('answer_tester.on', 'answer_tester.add', 'answer_tester.add_per_day');
UPDATE harness.agents SET status = 'paused' WHERE slug IN ('answer-tester', 'answer-tester-check');   -- its runs keep pointing at it
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261226160000', '20261226160100');
  END IF;
END $$;
COMMIT;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_target;
