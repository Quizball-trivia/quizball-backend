-- Undoes 20261228110000_harness_goal_gate.sql (and its validation). Roll the server and the agents back first.
-- Goals the gate put in the game stay there: undo them in HQ before this, or after it, that works without the gate too.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10min';
DELETE FROM harness.jobs WHERE kind = 'goal_read';
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
UPDATE harness.goal_boards SET state = 'waiting', job_id = NULL, answer = NULL, updated_at = now() WHERE state = 'read';
ALTER TABLE harness.goal_boards DROP CONSTRAINT goal_boards_state_check;
ALTER TABLE harness.goal_boards ADD CONSTRAINT goal_boards_state_check CHECK (state IN ('draw', 'check', 'facts', 'waiting', 'live', 'refused', 'no_clip', 'dropped', 'undone'));
DROP INDEX harness.harness_goal_boards_open;
CREATE UNIQUE INDEX harness_goal_boards_open ON harness.goal_boards (goal_id) WHERE state IN ('draw', 'check', 'facts', 'waiting', 'live');
DROP TABLE harness.goal_facts;
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
BEGIN
  kinds := replace(kinds, ' OR (kind = ''goal_read''::text)', '');
  IF kinds IS NULL OR position('goal_read' IN kinds) > 0 THEN RAISE EXCEPTION 'the kind rule of harness.jobs changed shape; put it back by hand before this rollback'; END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK (%s) NOT VALID', kinds);
END $$;
DELETE FROM harness.policies WHERE key IN ('goals.auto', 'goals.auto_per_day');
-- Its runs stay, so the agent is only paused.
UPDATE harness.agents SET status = 'paused' WHERE slug = 'goal-reader';
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261228110000', '20261228110100');
  END IF;
END $$;
COMMIT;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
