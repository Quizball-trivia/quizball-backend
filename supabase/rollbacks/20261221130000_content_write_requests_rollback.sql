-- Undoes 20261221130000_content_write_requests.sql. Requests and what was written for them go with it; questions
-- already added to the pool stay.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
UPDATE harness.agents SET status = 'paused' WHERE slug = 'kickoff-writer';
DELETE FROM harness.policies WHERE key IN ('content_write.zone_match.on', 'content_write.zone_match.per_day');
DROP FUNCTION IF EXISTS harness.content_write_stock(text, jsonb);
DROP FUNCTION IF EXISTS harness.content_write_stat_context(uuid, uuid);
DROP FUNCTION IF EXISTS harness.content_write_take_stat(text);
DROP FUNCTION IF EXISTS harness.content_write_fail(uuid, uuid, text);
DROP FUNCTION IF EXISTS harness.content_write_done(uuid, uuid, text, jsonb);
DROP FUNCTION IF EXISTS harness.content_write_submit(uuid, uuid, text, jsonb);
DROP FUNCTION IF EXISTS harness.content_write_take(text, text);
DROP TRIGGER IF EXISTS harness_jobs_write_request_kind ON harness.jobs;
DROP FUNCTION IF EXISTS harness.content_write_job_kind();
DELETE FROM harness.jobs WHERE kind = 'content_write';
DROP INDEX IF EXISTS harness.harness_jobs_one_live_per_write_request;
-- The rules on a job's kind and target go back to what they were, whatever other releases added to them since. The
-- target rule names the column: left in, dropping the column would drop the whole rule, so that stops the rollback.
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  kinds := replace(kinds, ' OR (kind = ''content_write''::text)', '');
  target := replace(target, ' OR (write_request_id IS NOT NULL)', '');
  IF position('content_write' IN kinds) > 0 OR position('write_request_id' IN target) > 0 THEN
    RAISE EXCEPTION 'harness.jobs rules changed shape; put them back by hand before this rollback';
  END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK (%s) NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK (%s) NOT VALID', target);
END $$;
ALTER TABLE harness.jobs DROP COLUMN IF EXISTS write_request_id;
DROP TABLE IF EXISTS harness.content_fact_stock;
DROP TABLE IF EXISTS harness.content_write_items;
DROP TABLE IF EXISTS harness.content_write_requests;
COMMIT;
-- Validated apart, so the queue is not scanned under the lock above.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_target;
COMMIT;
