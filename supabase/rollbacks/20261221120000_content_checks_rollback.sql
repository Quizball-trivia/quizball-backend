-- Undoes 20261221120000_content_checks.sql. The check records and the change history go with it.
-- Undo 20261221130000 first (its rollback), as its rules are written on top of these.
-- The wording index of 20261221150300 first, without blocking the pool (outside a transaction): it uses
-- zone_prompt_keys and zone_prompt_key, which go below.
DROP INDEX CONCURRENTLY IF EXISTS public.room_pool_zone_wordings;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DROP TRIGGER IF EXISTS room_pool_log_insert ON public.room_pool;
DROP TRIGGER IF EXISTS room_pool_log_update ON public.room_pool;
DROP TRIGGER IF EXISTS room_pool_log_delete ON public.room_pool;
DROP FUNCTION IF EXISTS public.log_content_change();
-- The pool is let go at once: everything after is on the job queue and the new tables only.
COMMIT;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DELETE FROM harness.jobs WHERE kind = 'content_check';
DROP FUNCTION IF EXISTS harness.content_check_done(uuid, uuid, uuid, jsonb);
DROP TABLE IF EXISTS harness.content_round_answers;
-- The rules on a job's kind and target go back to what they were, whatever other releases added to them since. If
-- they no longer read as this migration left them, stop: dropping the column would silently drop the target rule.
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  kinds := replace(replace(kinds, ' OR (kind = ''content_check''::text)', ''), ', ''content_check''::text', '');
  target := replace(target, ' OR (content_round_id IS NOT NULL)', '');
  IF kinds IS NULL OR target IS NULL OR position('content_check' IN kinds) > 0 OR position('content_round_id' IN target) > 0 THEN
    RAISE EXCEPTION 'harness.jobs rules changed shape; put them back by hand before this rollback';
  END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  -- NOT VALID: no scan of the queue under this lock; validated in its own transaction at the end.
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK (%s) NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK (%s) NOT VALID', target);
END $$;
ALTER TABLE harness.jobs DROP COLUMN IF EXISTS content_round_id;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target') THEN
    RAISE EXCEPTION 'harness.jobs lost its kind or target rule';
  END IF;
END $$;
DROP TABLE IF EXISTS harness.content_rounds;
DROP TABLE IF EXISTS public.content_changes, public.content_checks, public.content_check_runs, public.content_pending;
-- Left by the one-live-copy rollback for the code of this release; gone with it now.
DROP FUNCTION IF EXISTS public.zone_prompt_keys(jsonb);
DROP FUNCTION IF EXISTS public.zone_prompt_key(text);
DELETE FROM harness.policies WHERE key IN ('content_check.zone_match.on', 'content_check.zone_match.per_day');
UPDATE harness.agents SET status = 'paused' WHERE slug IN ('answer-checker-codex', 'answer-checker-claude');
COMMIT;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_target;
COMMIT;
