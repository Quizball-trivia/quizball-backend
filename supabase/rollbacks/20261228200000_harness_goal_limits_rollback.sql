-- Undoes 20261228200000_harness_goal_limits.sql (and 20261228200100, which counts what was spent before), before 20261228140000 is undone.
-- First switch goals.auto off in HQ, then roll the server and the agents back, then run this: without it nothing counts
-- the calls and nothing keeps a bad mark and the gate apart, so the gate stays off here too.
-- What was spent (harness.goal_calls) and the two limits in harness.policies stay, so that nothing starts from zero when
-- it comes back; 20261228200100 then counts the runs in between.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
UPDATE harness.policies SET value = 'false'::jsonb WHERE key = 'goals.auto';
DROP TRIGGER IF EXISTS goal_call_counted ON harness.runs;
DROP TRIGGER IF EXISTS goal_mark_turn ON harness.content_marks;
DROP TRIGGER IF EXISTS goal_gate_only ON harness.goal_boards;
DROP FUNCTION IF EXISTS harness.goal_gate_only();
DROP FUNCTION IF EXISTS harness.goal_gate_version();
DROP FUNCTION IF EXISTS harness.goal_call_counted();
DROP FUNCTION IF EXISTS harness.goal_mark_turn();
DROP FUNCTION IF EXISTS harness.goal_repairs_today();
DROP FUNCTION IF EXISTS harness.goal_calls_today();
DROP FUNCTION IF EXISTS harness.goal_calls_most(text);
-- As 20261226203000 wrote it.
CREATE OR REPLACE FUNCTION harness.goal_done(p_job uuid, p_token uuid, p_run uuid, p_answer jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  p_model text;
BEGIN
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND starts_with(kind, 'goal_') FOR UPDATE;
  IF NOT FOUND OR j.status <> 'running' OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until <= clock_timestamp() THEN RETURN false; END IF;
  SELECT r.model INTO p_model FROM harness.runs r
   WHERE r.id = p_run AND r.job_id = p_job AND r.agent_slug = j.agent_slug AND r.status = 'succeeded' AND r.started_at >= j.started_at;
  IF p_model IS NULL OR jsonb_typeof(p_answer) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  UPDATE harness.goal_boards SET answer = p_answer || jsonb_build_object('model', left(p_model, 80)), updated_at = now()
   WHERE job_id = p_job AND state = substr(j.kind, 6);
  RETURN FOUND;
END;
$$;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261228200000', '20261228200100');
  END IF;
END $$;
COMMIT;
