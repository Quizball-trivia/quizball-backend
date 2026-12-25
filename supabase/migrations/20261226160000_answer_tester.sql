-- The Answer Tester: every day an agent answers questions of every game where players type, without seeing our answers;
-- the server tries each answer by the game's own rules; a second agent checks what was refused; what both find right is
-- added (harness.answer-tester.ts). Private: these rows hold answers.
SET LOCAL lock_timeout = '3s';

-- One hunt: a few questions of one game.
CREATE TABLE harness.answer_hunts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number      integer GENERATED ALWAYS AS IDENTITY,
  game        text NOT NULL CHECK (char_length(game) BETWEEN 1 AND 40),
  -- hunt: the first agent answers · check: the second one checks what the game refused · done · failed
  step        text NOT NULL DEFAULT 'hunt' CHECK (step IN ('hunt', 'check', 'done', 'failed')),
  -- [{id, day, title, kind}]
  questions   jsonb NOT NULL CHECK (jsonb_typeof(questions) = 'array'),
  answers     jsonb CHECK (jsonb_typeof(answers) = 'array'),
  answered_by text,
  -- What the game refused: [{n, question, answer, forms, cause, means, page}]
  refused     jsonb CHECK (jsonb_typeof(refused) = 'array'),
  checked     jsonb CHECK (jsonb_typeof(checked) = 'array'),
  checked_by  text,
  -- {answers, accepted, refused, right, added}
  result      jsonb,
  error       text,
  -- A server is working on it until then.
  held_until  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX harness_answer_hunts_recent ON harness.answer_hunts (created_at DESC);
CREATE UNIQUE INDEX harness_answer_hunts_one_open ON harness.answer_hunts (game) WHERE step IN ('hunt', 'check');
ALTER TABLE harness.answer_hunts ENABLE ROW LEVEL SECURITY;

-- One answer, or its spellings, a game refused though it may be right.
CREATE TABLE harness.answer_finds (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hunt_id     uuid REFERENCES harness.answer_hunts(id) ON DELETE SET NULL,
  game        text NOT NULL,
  question_id text NOT NULL,
  question    text NOT NULL,
  day         date,
  answer      text NOT NULL,
  -- The spellings the game refused; empty: the answer itself was refused.
  forms       text[] NOT NULL DEFAULT '{}',
  cause       text NOT NULL CHECK (cause IN ('spelling', 'missing', 'unknown_name', 'no_data', 'not_on_list', 'other_answer')),
  verdict     text NOT NULL CHECK (verdict IN ('right', 'wrong', 'unsure')),
  -- The sentence quoted was found on the page by our own code.
  proved      boolean NOT NULL DEFAULT false,
  source      text,
  quote       text,
  why         text NOT NULL DEFAULT '',
  -- waiting: right, but not added yet · added · held: a person keeps it out · undone · closed: wrong or unsure
  state       text NOT NULL CHECK (state IN ('waiting', 'added', 'held', 'undone', 'closed')),
  -- What exactly was added and where, so that it can be taken out again.
  change      jsonb,
  note        text NOT NULL DEFAULT '',
  state_by    text,
  state_at    timestamptz NOT NULL DEFAULT now(),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (game, question_id, answer),
  CHECK (state NOT IN ('waiting', 'added') OR verdict = 'right'),
  CHECK (state <> 'added' OR change IS NOT NULL)
);
CREATE INDEX harness_answer_finds_state ON harness.answer_finds (state, state_at DESC);
CREATE INDEX harness_answer_finds_hunt ON harness.answer_finds (hunt_id);
ALTER TABLE harness.answer_finds ENABLE ROW LEVEL SECURITY;

-- As in 20261225100000: the rules only get wider, and 20261226160100 validates them.
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  IF kinds IS NULL OR target IS NULL THEN RAISE EXCEPTION 'harness.jobs is missing its kind or target rule'; END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK ((%s) OR kind = ''answer_hunt'') NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK ((%s) OR (kind = ''answer_hunt'' AND input ? ''hunt'')) NOT VALID', target);
END $$;

-- Saves what an agent handed in, but only from the job that still holds its lease on a hunt that waits for this step.
CREATE FUNCTION harness.answer_hunt_done(p_job uuid, p_token uuid, p_run uuid, p_items jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  given jsonb := (SELECT input FROM harness.jobs WHERE id = p_job AND kind = 'answer_hunt');
  p_model text;
BEGIN
  -- The hunt is locked before the job, as the backend does when it gives a hunt up.
  PERFORM 1 FROM harness.answer_hunts WHERE id = (given ->> 'hunt')::uuid AND step = given ->> 'step' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO j FROM harness.jobs WHERE id = p_job FOR UPDATE;
  IF j.status <> 'running' OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until <= clock_timestamp() THEN RETURN false; END IF;
  -- The model is the one of the run that gave this answer, never a name the caller sends.
  SELECT r.model INTO p_model FROM harness.runs r
   WHERE r.id = p_run AND r.job_id = p_job AND r.agent_slug = j.agent_slug AND r.status = 'succeeded' AND r.started_at >= j.started_at;
  IF p_model IS NULL THEN RETURN false; END IF;
  IF given ->> 'step' = 'hunt' THEN
    UPDATE harness.answer_hunts SET answers = p_items, answered_by = left(p_model, 80) WHERE id = (given ->> 'hunt')::uuid AND answers IS NULL;
    RETURN FOUND OR EXISTS (SELECT 1 FROM harness.answer_hunts WHERE id = (given ->> 'hunt')::uuid AND answers = p_items);
  END IF;
  UPDATE harness.answer_hunts SET checked = p_items, checked_by = left(p_model, 80) WHERE id = (given ->> 'hunt')::uuid AND checked IS NULL;
  RETURN FOUND OR EXISTS (SELECT 1 FROM harness.answer_hunts WHERE id = (given ->> 'hunt')::uuid AND checked = p_items);
END;
$$;
REVOKE ALL ON FUNCTION harness.answer_hunt_done(uuid, uuid, uuid, jsonb) FROM PUBLIC;

-- The checker runs on another model than the hunter: the same model would repeat its own mistake.
INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
SELECT v.slug, v.name, 'foundation', v.description, 'claude', v.model, NULL, primary_account, fallback_accounts, 60, 540000
  FROM harness.agents, (VALUES
    ('answer-tester', 'Answer Tester', 'claude-opus-5-6', 'Answers questions of every game every day without seeing our answers, from memory and from the web. The game''s own rules then say which answers it would refuse.'),
    ('answer-tester-check', 'Answer Tester''s checker', 'claude-sonnet-5-6', 'Checks on the web, on another model, the answers a game refused. Only what it finds right too is added.')
  ) AS v(slug, name, model, description)
 WHERE harness.agents.slug = 'answer-checker-claude'
ON CONFLICT (slug) DO UPDATE SET status = 'active';   -- paused by this migration's rollback
DO $$ BEGIN
  IF (SELECT count(*) FROM harness.agents WHERE slug IN ('answer-tester', 'answer-tester-check')) <> 2 THEN RAISE EXCEPTION 'answer-checker-claude is not here, so the Answer Tester has no accounts to start from'; END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('answer_tester.on', 'false'::jsonb, 'Answer Tester: whether it tries answers in every game each day.'),
  ('answer_tester.add', 'false'::jsonb, 'Answer Tester: whether an answer both agents find right goes into the game by itself. Off = it waits for a person.'),
  ('answer_tester.add_per_day', '60'::jsonb, 'Answer Tester: the most answers it adds by itself in a day.')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.answer_hunts, harness.answer_finds TO service_role;
    GRANT EXECUTE ON FUNCTION harness.answer_hunt_done(uuid, uuid, uuid, jsonb) TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
