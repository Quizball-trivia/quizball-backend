-- Undoes 20261228160000_harness_goal_limits.sql, before 20261228140000 is undone.
-- First switch goals.auto off in HQ, then roll the server and the agents back, then run this: without it nothing counts
-- the calls and nothing keeps a bad mark and the gate apart, so the gate stays off here too.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
UPDATE harness.policies SET value = 'false'::jsonb WHERE key = 'goals.auto';
DROP TRIGGER IF EXISTS goal_call_counted ON harness.runs;
DROP TRIGGER IF EXISTS goal_mark_turn ON harness.content_marks;
DROP FUNCTION IF EXISTS harness.goal_call_counted();
DROP FUNCTION IF EXISTS harness.goal_mark_turn();
DROP FUNCTION IF EXISTS harness.goal_calls_today();
DROP FUNCTION IF EXISTS harness.goal_calls_most(text);
DROP TABLE IF EXISTS harness.goal_calls;
DELETE FROM harness.policies WHERE key IN ('goals.calls_per_goal', 'goals.calls_per_day');
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261228160000';
  END IF;
END $$;
COMMIT;
