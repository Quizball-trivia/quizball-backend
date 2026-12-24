-- Undoes 20261225120000_harness_quality_readings.sql (and its validation). What the reader said goes with it. Roll the
-- server back first: HQ's game pages read the table. Run it before the rollback of 20261225100000, whose rule is inside this one.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DELETE FROM harness.jobs WHERE kind = 'quality_read';
DROP FUNCTION IF EXISTS harness.quality_read_done(uuid, uuid, uuid, jsonb);
DROP TABLE IF EXISTS harness.quality_readings;
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  kinds := replace(replace(kinds, ' OR (kind = ''quality_read''::text)', ''), ', ''quality_read''::text', '');
  target := replace(target, ' OR ((kind = ''quality_read''::text) AND (input ? ''items''::text))', '');
  IF kinds IS NULL OR target IS NULL OR position('quality_read' IN kinds || target) > 0 THEN
    RAISE EXCEPTION 'harness.jobs rules changed shape; put them back by hand before this rollback';
  END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK (%s) NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK (%s) NOT VALID', target);
END $$;
DELETE FROM harness.policies WHERE key IN ('quality.on', 'quality.per_day');
UPDATE harness.agents SET status = 'paused' WHERE slug = 'quality-reader';   -- its runs keep pointing at it
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261225120000', '20261225120100');
  END IF;
END $$;
COMMIT;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_target;
