-- The Goal maker (harness.goal-boards.ts): a goal of Guess the Goal is drawn again from its own video clip. One agent
-- watches the clip and draws the board, another compares the two, a third checks the texts, and a person has the last
-- look: nothing here goes into the game by itself. One row per goal taken. Private.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.goal_boards (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  goal_id      uuid NOT NULL REFERENCES public.goal_choreographies (id) ON DELETE CASCADE,
  -- The clip it is drawn from: with another clip the goal is tried again.
  clip         text NOT NULL,
  -- draw → check → facts → waiting (for a person) → live. "no_clip": the clip does not show the goal; "dropped": it came
  -- to nothing and may come back; "undone": it was live and a person took it out.
  state        text NOT NULL DEFAULT 'draw' CHECK (state IN ('draw', 'check', 'facts', 'waiting', 'live', 'refused', 'no_clip', 'dropped', 'undone')),
  -- What the agent measured, in seconds of the clip, and the same board at the pace of the game.
  board        jsonb CHECK (jsonb_typeof(board) = 'object'),
  game         jsonb CHECK (jsonb_typeof(game) = 'object'),
  -- What each step said, with its model.
  said         jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(said) = 'object'),
  -- What the agent of the open job handed in, until the server has read it.
  answer       jsonb,
  job_id       uuid REFERENCES harness.jobs (id) ON DELETE SET NULL,
  -- Times it was drawn, and jobs of this step that came to nothing.
  rounds       smallint NOT NULL DEFAULT 0,
  lost         smallint NOT NULL DEFAULT 0,
  reason       text NOT NULL DEFAULT '',
  -- The goal as it was before this board went live.
  before       jsonb CHECK (jsonb_typeof(before) = 'object'),
  decided_by   text,
  decided_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX harness_goal_boards_open ON harness.goal_boards (goal_id) WHERE state IN ('draw', 'check', 'facts', 'waiting', 'live');
CREATE INDEX harness_goal_boards_goal ON harness.goal_boards (goal_id, created_at DESC);
CREATE INDEX harness_goal_boards_day ON harness.goal_boards (created_at);
CREATE INDEX harness_goal_boards_job ON harness.goal_boards (job_id) WHERE job_id IS NOT NULL;
ALTER TABLE harness.goal_boards ENABLE ROW LEVEL SECURITY;

-- As in 20261226190000: the rules only get wider, and 20261226203100 validates them.
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  IF kinds IS NULL OR target IS NULL THEN RAISE EXCEPTION 'harness.jobs is missing its kind or target rule'; END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK ((%s) OR kind IN (''goal_draw'', ''goal_check'', ''goal_facts'')) NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK ((%s) OR (starts_with(kind, ''goal_'') AND input ? ''board'')) NOT VALID', target);
END $$;

-- Hands in what an agent said of its goal, and only while the job still holds its lease.
CREATE FUNCTION harness.goal_done(p_job uuid, p_token uuid, p_run uuid, p_answer jsonb)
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
REVOKE ALL ON FUNCTION harness.goal_done(uuid, uuid, uuid, jsonb) FROM PUBLIC;

-- A clip takes longer to watch than any text to read. Nothing may run for 15 minutes: start_run calls that a leftover.
ALTER TABLE harness.agents DROP CONSTRAINT agents_timeout_ms_check;
ALTER TABLE harness.agents ADD CONSTRAINT agents_timeout_ms_check CHECK (timeout_ms >= 30000 AND timeout_ms <= 840000);

INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
SELECT a.slug, a.name, 'foundation', a.what, 'claude', 'claude-opus-5-6', NULL, c.primary_account, c.fallback_accounts, a.turns, 840000
  FROM harness.agents c, (VALUES
    ('goal-analyst', 'Goal Analyst', 'Watches the clip of a famous goal frame by frame and draws it as a board for Guess the Goal: who stood where, every pass, run and shot, at the second it happened.', 60),
    ('goal-checker', 'Goal Checker', 'Puts a drawn goal next to its clip and says where the two differ: the side of the pitch, the players, the ball, the time and the finish.', 30)
  ) AS a(slug, name, what, turns)
 WHERE c.slug = 'answer-checker-claude'
-- Its rollback paused them and took the time.
ON CONFLICT (slug) DO UPDATE SET status = 'active', timeout_ms = excluded.timeout_ms;
DO $$ BEGIN
  IF (SELECT count(*) FROM harness.agents WHERE slug IN ('goal-analyst', 'goal-checker')) < 2 THEN RAISE EXCEPTION 'answer-checker-claude is not here, so the goal agents have no accounts to start from'; END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('goals.on', 'false'::jsonb, 'Goal maker: whether it takes waiting goals of Guess the Goal each day and draws them from their clips. A person puts each one in the game.'),
  ('goals.per_day', '4'::jsonb, 'Goal maker: how many goals it draws each day.')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.goal_boards TO service_role;
    GRANT EXECUTE ON FUNCTION harness.goal_done(uuid, uuid, uuid, jsonb) TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
