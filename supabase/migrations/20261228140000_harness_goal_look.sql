-- The last step before a goal goes into the game by itself: another make puts the finished animation next to the clip and
-- lists what differs. The answer is kept with a hash of that animation, and the gate (harness.goal-gate.ts) asks for it.
SET LOCAL lock_timeout = '3s';

ALTER TABLE harness.goal_boards DROP CONSTRAINT goal_boards_state_check;
ALTER TABLE harness.goal_boards ADD CONSTRAINT goal_boards_state_check CHECK (state IN ('draw', 'check', 'facts', 'read', 'look', 'waiting', 'live', 'refused', 'no_clip', 'dropped', 'undone'));
DROP INDEX harness.harness_goal_boards_open;
CREATE UNIQUE INDEX harness_goal_boards_open ON harness.goal_boards (goal_id) WHERE state IN ('draw', 'check', 'facts', 'read', 'look', 'waiting', 'live');

-- What its rollback set aside may meet this gate again, unless a person decided on it since: that one stays theirs.
UPDATE harness.goal_boards SET said = CASE WHEN said ->> 'set_aside' = coalesce(decided_at::text, '') THEN said - '{hand,set_aside}'::text[] ELSE said - 'set_aside' END WHERE said ? 'set_aside';

-- As in 20261228110000: the rule only gets wider, and 20261228140100 validates it.
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
BEGIN
  IF kinds IS NULL THEN RAISE EXCEPTION 'harness.jobs is missing its kind rule'; END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK ((%s) OR kind = ''goal_look'') NOT VALID', kinds);
END $$;

-- No stand-in, as for the reader: one of the drawer's own make proves nothing.
INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
SELECT 'goal-looker', 'Goal Looker', 'checking', 'Puts the finished animation of a goal next to its clip, without knowing which goal it is or what others said of it, and lists every difference and whether a player would notice it.',
       provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms
  FROM harness.agents WHERE slug = 'goal-reader'
-- Its rollback paused it.
ON CONFLICT (slug) DO UPDATE SET status = 'active';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM harness.agents WHERE slug = 'goal-looker') THEN RAISE EXCEPTION 'goal-reader is not here, so the goal looker has no accounts to start from'; END IF;
END $$;

NOTIFY pgrst, 'reload schema';
