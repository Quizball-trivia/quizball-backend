-- The gate of the Goal maker (harness.goal-gate.ts): with `goals.auto` on, a drawn goal is read once more by an AI of
-- another make that sees only the clip; when both say the same and our football database agrees, it goes into the game
-- without a person, a few a day. Private.
SET LOCAL lock_timeout = '3s';

-- "read": drawn, compared and looked up; the second reader has it.
ALTER TABLE harness.goal_boards DROP CONSTRAINT goal_boards_state_check;
ALTER TABLE harness.goal_boards ADD CONSTRAINT goal_boards_state_check CHECK (state IN ('draw', 'check', 'facts', 'read', 'waiting', 'live', 'refused', 'no_clip', 'dropped', 'undone'));
DROP INDEX harness.harness_goal_boards_open;
CREATE UNIQUE INDEX harness_goal_boards_open ON harness.goal_boards (goal_id) WHERE state IN ('draw', 'check', 'facts', 'read', 'waiting', 'live');

-- What our football database has on a goal: a list, because a goal does not always say which of his goals of a match it is.
-- A script brings it from the data server. No row: the goal waits for a person.
CREATE TABLE harness.goal_facts (
  goal_id     uuid PRIMARY KEY REFERENCES public.goal_choreographies (id) ON DELETE CASCADE,
  facts       jsonb NOT NULL CHECK (jsonb_typeof(facts) = 'array'),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE harness.goal_facts ENABLE ROW LEVEL SECURITY;

-- As in 20261226203000: the rule only gets wider, and 20261228110100 validates it.
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
BEGIN
  IF kinds IS NULL THEN RAISE EXCEPTION 'harness.jobs is missing its kind rule'; END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK ((%s) OR kind = ''goal_read'') NOT VALID', kinds);
END $$;

-- No stand-in: one of the drawer's own make proves nothing, so without Codex the goal waits.
INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
SELECT 'goal-reader', 'Goal Reader', 'checking', 'Watches the clip of a goal without knowing which goal it is and without our drawing, and says who has the ball, where and when. The server compares that with the drawing.',
       'codex', 'gpt-6.3-astra', 'high', primary_account, fallback_accounts, 10, 840000
  FROM harness.agents WHERE slug = 'answer-checker-codex'
-- Its rollback paused it.
ON CONFLICT (slug) DO UPDATE SET status = 'active';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM harness.agents WHERE slug = 'goal-reader') THEN RAISE EXCEPTION 'answer-checker-codex is not here, so the goal reader has no accounts to start from'; END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('goals.auto', 'false'::jsonb, 'Goal maker: whether a goal goes into the game without a person when a second AI that sees only the clip says the same as the drawing and our football database agrees. Works only while goals.on is on.'),
  ('goals.auto_per_day', '2'::jsonb, 'Goal maker: how many goals may go into the game by themselves each day.')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.goal_facts TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
