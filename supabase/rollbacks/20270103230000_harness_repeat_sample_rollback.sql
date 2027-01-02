-- Undo of 20270104000000 and 20270103230100. The worker goes back first. The counts of past weeks are lost.
BEGIN;
SET LOCAL lock_timeout = '2s';
DELETE FROM harness.jobs WHERE kind = 'repeat_sample';
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  kinds := replace(kinds, ' OR (kind = ''repeat_sample''::text)', '');
  target := replace(target, ' OR ((kind = ''repeat_sample''::text) AND (input ? ''items''::text))', '');
  IF kinds IS NULL OR target IS NULL OR position('repeat_sample' IN kinds || target) > 0 THEN
    RAISE EXCEPTION 'harness.jobs rules changed shape; put them back by hand before this rollback';
  END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK (%s) NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK (%s) NOT VALID', target);
END $$;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20270103230000', '20270103230100');
  END IF;
END $$;
COMMIT;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_target;
