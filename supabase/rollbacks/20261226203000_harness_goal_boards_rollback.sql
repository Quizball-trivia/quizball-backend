-- Undoes 20261226203000_harness_goal_boards.sql (and its validation). Roll the server and the agents back first.
-- Goals that were put in the game stay there, and what is needed to put the old boards back goes with the table: to take
-- them out too, undo them in HQ before this.
-- The jobs go first and on their own: for each one its runs are looked through, which takes a while.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10min';
DELETE FROM harness.jobs WHERE starts_with(kind, 'goal_');
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
DROP FUNCTION IF EXISTS harness.goal_done(uuid, uuid, uuid, jsonb);
DROP TABLE IF EXISTS harness.goal_boards;
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  kinds := replace(kinds, ' OR (kind = ANY (ARRAY[''goal_draw''::text, ''goal_check''::text, ''goal_facts''::text]))', '');
  target := replace(target, ' OR (starts_with(kind, ''goal_''::text) AND (input ? ''board''::text))', '');
  IF kinds IS NULL OR target IS NULL OR position('goal_' IN kinds || target) > 0 THEN
    RAISE EXCEPTION 'harness.jobs rules changed shape; put them back by hand before this rollback';
  END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK (%s) NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK (%s) NOT VALID', target);
END $$;
DELETE FROM harness.policies WHERE key IN ('goals.on', 'goals.per_day');
-- Their runs stay, so the agents are only paused.
UPDATE harness.agents SET status = 'paused', timeout_ms = 540000 WHERE slug IN ('goal-analyst', 'goal-checker');
ALTER TABLE harness.agents DROP CONSTRAINT agents_timeout_ms_check;
ALTER TABLE harness.agents ADD CONSTRAINT agents_timeout_ms_check CHECK (timeout_ms >= 30000 AND timeout_ms <= 540000);
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261226203000', '20261226203100');
  END IF;
END $$;
COMMIT;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_target;
