-- The Question Checker's second step: a question both checkers turned down is repaired by an agent, the new text goes
-- through both checkers blind like any other, and only when both agree does it come back. Every change is kept here.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE harness.question_repairs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id uuid NOT NULL REFERENCES public.questions(id) ON DELETE CASCADE,
  -- writing: the repairer is at work · proposed: waits for both checkers · back: both agreed, it is played again
  -- failed: it stays off, for a person (note says why)
  state       text NOT NULL DEFAULT 'writing' CHECK (state IN ('writing', 'proposed', 'back', 'failed')),
  round_id    uuid REFERENCES harness.content_rounds(id) ON DELETE SET NULL,
  -- {prompt, explanation, options: [{en, ka, …}], correctIndex}: as it was taken off, and as it is proposed.
  before      jsonb NOT NULL,
  after       jsonb,
  objections  text,
  note        text,
  source      text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  decided_at  timestamptz,
  CHECK (state NOT IN ('proposed', 'back') OR after IS NOT NULL)
);
CREATE UNIQUE INDEX harness_question_repairs_one_open ON harness.question_repairs (question_id) WHERE state IN ('writing', 'proposed');
CREATE INDEX harness_question_repairs_question ON harness.question_repairs (question_id, created_at DESC);
ALTER TABLE harness.question_repairs ENABLE ROW LEVEL SECURITY;

-- A repair round is a content round of its own (game 'bank_repair') with one job. NOT VALID: the rules only get wider,
-- 20261224230010 validates them without blocking the queue.
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
BEGIN
  IF kinds IS NULL THEN RAISE EXCEPTION 'harness.jobs is missing its kind rule'; END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT IF EXISTS harness_jobs_content_round;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK ((%s) OR kind = ''content_repair'') NOT VALID', kinds);
  ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_content_round CHECK ((kind IN ('content_check', 'content_repair')) = (content_round_id IS NOT NULL)) NOT VALID;
END $$;

-- The repairer's hand-in, under its job's lease (as harness.content_check_done).
CREATE FUNCTION harness.content_repair_done(p_job uuid, p_token uuid, p_run uuid, p_items jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  p_model text;
BEGIN
  -- The round is locked before the job, as the backend does when it gives a round up.
  PERFORM 1 FROM harness.content_rounds WHERE id = (SELECT content_round_id FROM harness.jobs WHERE id = p_job AND kind = 'content_repair') AND status = 'checking' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND kind = 'content_repair' FOR UPDATE;
  IF NOT FOUND OR j.status <> 'running' OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until <= clock_timestamp() THEN RETURN false; END IF;
  SELECT r.model INTO p_model FROM harness.runs r
   WHERE r.id = p_run AND r.job_id = p_job AND r.agent_slug = j.agent_slug AND r.status = 'succeeded' AND r.started_at >= j.started_at;
  IF p_model IS NULL THEN RETURN false; END IF;
  INSERT INTO harness.content_round_answers (round_id, checker, model, items)
  VALUES (j.content_round_id, 'repairer', left(p_model, 80), p_items) ON CONFLICT (round_id, checker) DO NOTHING;
  IF FOUND THEN RETURN true; END IF;
  RETURN EXISTS (SELECT 1 FROM harness.content_round_answers WHERE round_id = j.content_round_id AND checker = 'repairer' AND items = p_items);
END;
$$;
REVOKE ALL ON FUNCTION harness.content_repair_done(uuid, uuid, uuid, jsonb) FROM PUBLIC;

INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
SELECT 'question-repairer', 'Question Repairer', 'foundation',
       'Repairs questions both checkers turned down with the smallest change, in every language. It only proposes: the question comes back when both checkers agree with the new text.',
       provider, model, effort, primary_account, fallback_accounts, 60, 540000
  FROM harness.agents WHERE slug = 'answer-checker-claude'
ON CONFLICT (slug) DO UPDATE SET status = 'active';   -- paused by this migration's rollback

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON harness.question_repairs TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.content_repair_done(uuid, uuid, uuid, jsonb) TO service_role';
  END IF;
END $$;
NOTIFY pgrst, 'reload schema';
