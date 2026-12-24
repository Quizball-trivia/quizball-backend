-- Undoes 20261225100000_harness_day_judge.sql (and its validation). What the judge said goes with it. Roll the server
-- back first: without the table, days made from the facts are not stored while their judge switch is on.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DELETE FROM harness.jobs WHERE kind = 'day_judge';
DROP FUNCTION IF EXISTS harness.day_judge_done(uuid, uuid, uuid, jsonb);
DROP TABLE IF EXISTS harness.day_readings;
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  kinds := replace(replace(kinds, ' OR (kind = ''day_judge''::text)', ''), ', ''day_judge''::text', '');
  target := replace(target, ' OR ((kind = ''day_judge''::text) AND (input ? ''reading''::text))', '');
  IF kinds IS NULL OR target IS NULL OR position('day_judge' IN kinds || target) > 0 THEN
    RAISE EXCEPTION 'harness.jobs rules changed shape; put them back by hand before this rollback';
  END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK (%s) NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK (%s) NOT VALID', target);
END $$;
DELETE FROM harness.policies WHERE key IN ('days.shared-player.judge', 'days.dato-falso.judge', 'days.conexiones.judge', 'days.buscaminas.judge');
UPDATE harness.agents SET status = 'paused' WHERE slug = 'day-judge';   -- its runs keep pointing at it
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261225100000', '20261225100100');
  END IF;
END $$;
COMMIT;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_target;
