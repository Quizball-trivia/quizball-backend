-- Undoes 20261226190000_harness_type_drafts.sql (and its validation). Roll the server and the agents back first.
-- Questions the line published stay published, and what is needed to put them back goes with the table: to take them out
-- too, undo them in HQ before this (POST /api/v1/admin/daily-questions/undo with {"all": true}).
-- The jobs go first and on their own: for each one its runs and verdicts are looked through, which takes a while, and
-- nothing else may wait for that.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10min';
DELETE FROM harness.jobs WHERE starts_with(kind, 'types_');
COMMIT;

-- Dropping the table locks public.questions for reading too (its foreign key), so this part has to be short.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
DROP FUNCTION IF EXISTS harness.types_done(uuid, uuid, uuid, jsonb);
DROP TABLE IF EXISTS harness.type_drafts;
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  kinds := replace(kinds, ' OR (kind = ANY (ARRAY[''types_judge''::text, ''types_answer''::text, ''types_facts''::text, ''types_write''::text, ''types_read''::text]))', '');
  target := replace(target, ' OR (starts_with(kind, ''types_''::text) AND (input ? ''items''::text))', '');
  IF kinds IS NULL OR target IS NULL OR position('types_' IN kinds || target) > 0 THEN
    RAISE EXCEPTION 'harness.jobs rules changed shape; put them back by hand before this rollback';
  END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK (%s) NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK (%s) NOT VALID', target);
END $$;
DELETE FROM harness.policies WHERE key IN ('types.on', 'types.per_day', 'types.partner');
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261226190000', '20261226190100');
  END IF;
END $$;
COMMIT;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_target;
