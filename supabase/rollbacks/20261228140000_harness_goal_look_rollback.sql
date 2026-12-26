-- Undoes 20261228140000_harness_goal_look.sql (and 20261228140100 to 20261228140400), before 20261228110000 is undone.
-- First switch goals.auto off in HQ, then roll the server and the agents back, then run this. The server before it has a
-- gate that knows nothing of the look and of what the other steps were about, so nothing on its way may meet that gate:
-- it is switched off here too, and all of it is set aside for a person ("hand"), also when somebody switches it on again.
BEGIN;
SET LOCAL lock_timeout = '2s';
UPDATE harness.policies SET value = 'false'::jsonb WHERE key = 'goals.auto';
UPDATE harness.goal_boards SET said = said || jsonb_build_object('hand', true, 'set_aside', coalesce(decided_at::text, '')), updated_at = now()
 WHERE state IN ('draw', 'check', 'facts', 'read', 'look', 'waiting') AND NOT said ? 'hand';
-- The server before it knows a board only by the address its goal has, and there may be another video by now. So a drawing
-- that is still on its way keeps the address of its copy: that server then does not put it in the game (“another clip since
-- it was drawn”), and draws it again when a person sends it back. What came to an end gets the old address, or it would be
-- taken for a goal nobody has drawn.
UPDATE harness.goal_boards b SET clip = g.mirrored_url FROM public.goal_choreographies g
 WHERE g.id = b.goal_id AND b.state IN ('refused', 'no_clip', 'dropped', 'undone') AND b.said ->> 'from' = g.mirrored_url AND b.clip <> g.mirrored_url;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10min';
DELETE FROM harness.jobs WHERE kind = 'goal_look';
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
UPDATE harness.goal_boards SET state = 'waiting', job_id = NULL, answer = NULL, updated_at = now() WHERE state = 'look';
ALTER TABLE harness.goal_boards DROP CONSTRAINT goal_boards_state_check;
ALTER TABLE harness.goal_boards ADD CONSTRAINT goal_boards_state_check CHECK (state IN ('draw', 'check', 'facts', 'read', 'waiting', 'live', 'refused', 'no_clip', 'dropped', 'undone')) NOT VALID;
-- The wider index does the same work for the states that are left. Before 20261228140400 the old one is still there.
DO $$ BEGIN
  IF to_regclass('harness.harness_goal_boards_open') IS NULL THEN ALTER INDEX harness.harness_goal_boards_one_open RENAME TO harness_goal_boards_open; ELSE DROP INDEX IF EXISTS harness.harness_goal_boards_one_open; END IF;
END $$;
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
BEGIN
  kinds := replace(kinds, ' OR (kind = ''goal_look''::text)', '');
  IF kinds IS NULL OR position('goal_look' IN kinds) > 0 THEN RAISE EXCEPTION 'the kind rule of harness.jobs changed shape; put it back by hand before this rollback'; END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK (%s) NOT VALID', kinds);
END $$;
-- Its runs stay, so the agent is only paused.
UPDATE harness.agents SET status = 'paused' WHERE slug = 'goal-looker';
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261228140000', '20261228140100', '20261228140200', '20261228140300', '20261228140400');
  END IF;
END $$;
COMMIT;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
ALTER TABLE harness.goal_boards VALIDATE CONSTRAINT goal_boards_state_check;
