-- Undoes 20261229130000_harness_goal_clip_looks.sql. First the server goes back (an older one does not know the table and the setting), then this runs.
-- No goal is changed. Clips we put together are taken back by the script that brought them, BEFORE this: afterwards nothing says any more that a person has to decide on them.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
SELECT pg_advisory_xact_lock(hashtext('harness_goal_boards'));
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM harness.goal_clip_looks l JOIN public.goal_choreographies g ON g.id = l.goal_id AND g.mirrored_url = l.clip WHERE l.cut AND g.status <> 'published') THEN
    RAISE EXCEPTION 'Some goals still have a clip we put together. Take those back first.';
  END IF;
END $$;
CREATE OR REPLACE FUNCTION harness.goal_gate_version() RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = harness, pg_temp AS $$ SELECT 2 $$;
DELETE FROM harness.policies WHERE key = 'goals.most_waiting';
DROP TABLE harness.goal_clip_looks;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261229130000';
  END IF;
END $$;
COMMIT;
