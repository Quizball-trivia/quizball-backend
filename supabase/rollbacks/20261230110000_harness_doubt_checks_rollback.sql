-- Undoes 20261230110000_harness_doubt_checks.sql (and its validation). Roll the server and the agents back first.
-- What the Doubt Checker took out of a game stays out: undo it in HQ before, while the table still says how.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10min';
DELETE FROM harness.jobs WHERE kind = 'doubt_check';
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
DROP FUNCTION IF EXISTS harness.doubt_check_done(uuid, uuid, uuid, jsonb);
DROP FUNCTION IF EXISTS harness.doubt_answer_ok(jsonb);
DROP TABLE IF EXISTS harness.doubt_checks;
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  kinds := replace(kinds, ' OR (kind = ''doubt_check''::text)', '');
  target := replace(target, ' OR ((kind = ''doubt_check''::text) AND (input ? ''check''::text))', '');
  IF kinds IS NULL OR target IS NULL OR position('doubt_check' IN kinds || target) > 0 THEN
    RAISE EXCEPTION 'harness.jobs rules changed shape; put them back by hand before this rollback';
  END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK (%s) NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK (%s) NOT VALID', target);
END $$;
DELETE FROM harness.policies WHERE key IN ('doubts.on', 'doubts.per_day');
-- Their runs stay, so the agents are only paused.
UPDATE harness.agents SET status = 'paused' WHERE slug IN ('doubt-checker-codex', 'doubt-checker-claude');
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261230110000', '20261230110100');
  END IF;
END $$;
COMMIT;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_target;
