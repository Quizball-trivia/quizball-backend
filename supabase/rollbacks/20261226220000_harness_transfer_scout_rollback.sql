-- Undoes 20261226220000_harness_transfer_scout.sql (and its validation). Switch transfers.on off, then roll HQ's page, the
-- server and the agents back first. On the Hetzner server remove transfers/state/news.json and news_said.json: an older
-- server refuses a report that speaks of the Scout's news.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10min';
DELETE FROM harness.jobs WHERE starts_with(kind, 'transfer_');
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
DROP FUNCTION IF EXISTS harness.transfer_done(uuid, uuid, uuid, jsonb);
DROP TABLE IF EXISTS harness.transfer_rounds, harness.transfer_played, harness.transfer_news;
ALTER TABLE harness.transfers DROP COLUMN IF EXISTS born;
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  kinds := replace(kinds, ' OR (kind = ANY (ARRAY[''transfer_news''::text, ''transfer_played''::text]))', '');
  target := replace(target, ' OR (starts_with(kind, ''transfer_''::text) AND (input ? ''round''::text))', '');
  IF kinds IS NULL OR target IS NULL OR position('transfer_' IN kinds || target) > 0 THEN
    RAISE EXCEPTION 'harness.jobs rules changed shape; put them back by hand before this rollback';
  END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK (%s) NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK (%s) NOT VALID', target);
END $$;
DELETE FROM harness.policies WHERE key IN ('transfers.on', 'transfers.per_day');
-- Its runs stay, so the agent is only paused.
UPDATE harness.agents SET status = 'paused' WHERE slug = 'transfer-scout';
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261226220000', '20261226220100');
  END IF;
END $$;
COMMIT;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_target;
