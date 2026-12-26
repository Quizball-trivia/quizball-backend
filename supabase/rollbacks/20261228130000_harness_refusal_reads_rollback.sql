-- Undoes 20261228130000_harness_refusal_reads.sql (and its validation). Roll the server and the agents back first.
-- The daily lines keep refused, judged, right and unsure; what was fixed, open and read at random goes with the columns.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10min';
DELETE FROM harness.jobs WHERE kind = 'refusal_read';
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
DROP FUNCTION IF EXISTS harness.refusal_read_done(uuid, uuid, uuid, jsonb);
DROP TABLE IF EXISTS harness.refusal_reads, harness.refused_checks;
ALTER TABLE harness.refused_answers DROP CONSTRAINT IF EXISTS refused_answers_reading, DROP COLUMN IF EXISTS owner, DROP COLUMN IF EXISTS decided;
ALTER TABLE harness.refused_days DROP CONSTRAINT IF EXISTS refused_days_reading, DROP COLUMN IF EXISTS different, DROP COLUMN IF EXISTS fixed, DROP COLUMN IF EXISTS still_open, DROP COLUMN IF EXISTS unclear,
  DROP COLUMN IF EXISTS sampled, DROP COLUMN IF EXISTS sample_right, DROP COLUMN IF EXISTS not_read;
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  kinds := replace(kinds, ' OR (kind = ''refusal_read''::text)', '');
  target := replace(target, ' OR ((kind = ''refusal_read''::text) AND (input ? ''items''::text))', '');
  IF kinds IS NULL OR target IS NULL OR position('refusal_read' IN kinds || target) > 0 THEN
    RAISE EXCEPTION 'harness.jobs rules changed shape; put them back by hand before this rollback';
  END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK (%s) NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK (%s) NOT VALID', target);
END $$;
DELETE FROM harness.policies WHERE key IN ('refusals.on', 'refusals.per_day');
-- Their runs stay, so the agents are only paused.
UPDATE harness.agents SET status = 'paused' WHERE slug IN ('refusal-reader-codex', 'refusal-reader-claude');
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261228130000', '20261228130100');
  END IF;
END $$;
COMMIT;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_target;
