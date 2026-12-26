-- Every refused answer read again (HQ → Content → Refused answers): what a day's line says of its fixes and of the random
-- sample, who works on an answer, the daily checks on the checking itself, and the outside readers' work. Private.
SET LOCAL lock_timeout = '3s';

ALTER TABLE harness.refused_days
  -- Different answers (one question, one text), however often they were typed.
  ADD COLUMN different    integer,
  -- Of the wrongly refused: the game accepts them now; it still refuses them.
  ADD COLUMN fixed        integer,
  ADD COLUMN still_open   integer,
  -- Nobody could say who was meant: not a wrong refusal.
  ADD COLUMN unclear      integer,
  -- A random part read by outside readers only, and how many of it two of them called right.
  ADD COLUMN sampled      integer,
  ADD COLUMN sample_right integer,
  -- Why this game's refusals of the day could not be read; empty when they were.
  ADD COLUMN not_read     text NOT NULL DEFAULT '';
ALTER TABLE harness.refused_answers
  ADD COLUMN owner   text NOT NULL DEFAULT '',
  -- What a person said of it, kept when the game starts to accept it: refused again one day, it is held or approved as before.
  ADD COLUMN decided text;
-- Rows are not read under the lock: 20261228130100 validates these.
ALTER TABLE harness.refused_days ADD CONSTRAINT refused_days_reading CHECK (
  least(different, fixed, still_open, unclear, sampled, sample_right) >= 0 AND sample_right <= sampled AND length(not_read) <= 200) NOT VALID;
ALTER TABLE harness.refused_answers ADD CONSTRAINT refused_answers_reading CHECK (length(owner) <= 80 AND decided IN ('ready', 'held')) NOT VALID;

CREATE TABLE harness.refused_checks (
  day             date PRIMARY KEY,
  -- Men who must stay refused, tried with every fix, and how many got in.
  wrong_men       integer NOT NULL CHECK (wrong_men >= 0),
  wrong_men_in    integer NOT NULL CHECK (wrong_men_in BETWEEN 0 AND wrong_men),
  -- Answers once proved right, played again, and how many the games refuse.
  tests           integer NOT NULL CHECK (tests >= 0),
  tests_broken    integer NOT NULL CHECK (tests_broken BETWEEN 0 AND tests),
  -- Answers left out of the outside reading, read all the same, and how many were right.
  skipped         integer NOT NULL CHECK (skipped >= 0),
  skipped_right   integer NOT NULL CHECK (skipped_right BETWEEN 0 AND skipped),
  -- Answers without a verdict for more than 48 hours.
  late            integer NOT NULL CHECK (late >= 0),
  sent_at         timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE harness.refused_checks ENABLE ROW LEVEL SECURITY;

-- One batch for an outside reader. The questions are in its job, the answers wait here until the computer that asked takes them.
CREATE TABLE harness.refusal_reads (
  id          text PRIMARY KEY CHECK (id ~ '^[a-f0-9]{16,40}$'),
  job_id      uuid REFERENCES harness.jobs (id) ON DELETE SET NULL,
  answers     jsonb CHECK (jsonb_typeof(answers) = 'array'),
  model       text,
  asked_at    timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz
);
CREATE INDEX harness_refusal_reads_asked ON harness.refusal_reads (asked_at);
CREATE INDEX harness_refusal_reads_job ON harness.refusal_reads (job_id) WHERE job_id IS NOT NULL;
ALTER TABLE harness.refusal_reads ENABLE ROW LEVEL SECURITY;

-- As in 20261225120000: the rules only get wider, and 20261228130100 validates them.
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  IF kinds IS NULL OR target IS NULL THEN RAISE EXCEPTION 'harness.jobs is missing its kind or target rule'; END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK ((%s) OR kind = ''refusal_read'') NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK ((%s) OR (kind = ''refusal_read'' AND input ? ''items'')) NOT VALID', target);
END $$;

-- Saves what a reader said of its batch, and only while the job still holds its lease.
CREATE FUNCTION harness.refusal_read_done(p_job uuid, p_token uuid, p_run uuid, p_items jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  p_model text;
BEGIN
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND kind = 'refusal_read' FOR UPDATE;
  IF NOT FOUND OR j.status <> 'running' OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until <= clock_timestamp() THEN RETURN false; END IF;
  SELECT r.model INTO p_model FROM harness.runs r
   WHERE r.id = p_run AND r.job_id = p_job AND r.agent_slug = j.agent_slug AND r.status = 'succeeded' AND r.started_at >= j.started_at;
  IF p_model IS NULL OR jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  UPDATE harness.refusal_reads SET answers = p_items, model = left(p_model, 80), answered_at = now() WHERE job_id = p_job AND answers IS NULL;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION harness.refusal_read_done(uuid, uuid, uuid, jsonb) FROM PUBLIC;

INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
SELECT v.slug, v.name, a.team, v.description, a.provider, v.model, v.effort, a.primary_account, a.fallback_accounts, 4, 540000
  FROM (VALUES
    ('refusal-reader-codex', 'Refusal Reader (Codex)', 'answer-checker-codex', 'gpt-6.3-astra', 'low',
     'Reads every typed answer our games refused, without seeing our football database, and says whether it was right. What it does not call wrong goes to the second reader.'),
    ('refusal-reader-claude', 'Refusal Reader (Claude)', 'answer-checker-claude', 'claude-sonnet-5-6', NULL,
     'The second reader of refused answers: sees only what the first one did not call wrong, and never what it said.')
  ) AS v (slug, name, pattern, model, effort, description) JOIN harness.agents a ON a.slug = v.pattern
ON CONFLICT (slug) DO UPDATE SET status = 'active';   -- paused by this migration's rollback
DO $$ BEGIN
  IF (SELECT count(*) FROM harness.agents WHERE slug IN ('refusal-reader-codex', 'refusal-reader-claude')) <> 2 THEN RAISE EXCEPTION 'The answer checkers are not here, so the refusal readers have no accounts to start from'; END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('refusals.on', 'false'::jsonb, 'Refused answers: whether outside readers read them again.'),
  ('refusals.per_day', '320'::jsonb, 'Refused answers: how many batches of about 60 answers the outside readers take in 24 hours, both readers together.')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.refused_checks, harness.refusal_reads TO service_role;
    GRANT EXECUTE ON FUNCTION harness.refusal_read_done(uuid, uuid, uuid, jsonb) TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
