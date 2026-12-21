-- Content checks: who checked a question of a game, what they found, and everything that ever changed in the pool.
-- Kick Off (zone_match) first. Every day the backend gives a few questions, without our answer, to two agents of
-- different model families; code compares what they say with our answer and decides. New tables: nothing is locked
-- but room_pool (its trigger, made last) and harness.jobs (a column and its rules, not re-checked here).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The latest check by each checker. `content_hash` is of the question as it was checked: a question rewritten since
-- counts as unchecked. A question turned down before it ever entered the pool keeps its row, so it is not tried again.
CREATE TABLE public.content_checks (
  game          text NOT NULL,
  item_id       text NOT NULL,
  -- fable · neon (the review before launch) · claude · codex (the daily check) · person (switched back on by hand in HQ)
  checker       text NOT NULL CHECK (checker ~ '^[a-z0-9][a-z0-9-]{1,40}$'),
  model         text,
  content_hash  text NOT NULL,
  verdict       text NOT NULL CHECK (verdict IN ('ok', 'wrong', 'other_answer', 'ambiguous', 'stale', 'off_category', 'weak', 'translation', 'unsure')),
  how           text NOT NULL CHECK (how IN ('known', 'web', 'unsure')),
  note          text,
  source_url    text CHECK (source_url IS NULL OR source_url ~ '^https?://'),
  checked_at    timestamptz NOT NULL DEFAULT now(),
  -- The run a record came from (YYYYMMDDTHHMMSSZ-…): a blind re-check run, or a daily check round ('…-d' + its id).
  -- A pair counts only from one run.
  review_run    text CHECK (review_run IS NULL OR review_run ~ '^[0-9]{8}T[0-9]{6}Z-[a-z0-9]+$'),
  PRIMARY KEY (game, item_id, checker)
);

-- Every blind re-check run loaded, with a fingerprint of the whole export (its cut-off, its questions and every record):
-- a run loads once; the same export again changes nothing, another export under its id is refused.
CREATE TABLE public.content_check_runs (
  game       text NOT NULL,
  run        text NOT NULL CHECK (run ~ '^[0-9]{8}T[0-9]{6}Z-[a-z0-9]+$'),
  before     timestamptz NOT NULL,
  digest     text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  loaded_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game, run)
);

-- Questions of the pool that were loaded switched off only because nobody has agreed with them as they read now (no
-- objection either): for example a translation corrected after its review. The pool load writes this list; the daily
-- check asks about them, switches one on when both checkers agree, and takes it off the list once it has decided.
CREATE TABLE public.content_pending (
  game          text NOT NULL,
  item_id       text NOT NULL,
  content_hash  text NOT NULL,
  since         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game, item_id)
);

-- Everything that happened to a question: written by the trigger below, whoever or whatever made the change.
CREATE TABLE public.content_changes (
  id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  game     text NOT NULL,
  item_id  text NOT NULL,
  action   text NOT NULL CHECK (action IN ('added', 'switched_on', 'switched_off', 'rewritten', 'removed')),
  -- A person, 'daily check', or NULL when the change came from outside HQ (a content load).
  actor    text,
  reason   text,
  -- md5(payload::text) of the version the change was about (the one that went off, or the one that came on): HQ puts
  -- back by hand only the very version that was live.
  payload_md5 text,
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX content_changes_recent ON public.content_changes (game, at DESC);
CREATE INDEX content_changes_item ON public.content_changes (game, item_id);

CREATE FUNCTION public.log_content_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  did text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT NEW.enabled THEN RETURN NULL; END IF;
    did := 'added';
  ELSIF TG_OP = 'DELETE' THEN
    did := 'removed';
  ELSIF NEW.enabled IS DISTINCT FROM OLD.enabled THEN
    did := CASE WHEN NEW.enabled THEN 'switched_on' ELSE 'switched_off' END;
  ELSIF NEW.payload IS DISTINCT FROM OLD.payload THEN
    did := 'rewritten';
  ELSE
    RETURN NULL;
  END IF;
  INSERT INTO content_changes (game, item_id, action, actor, reason, payload_md5)
  VALUES (coalesce(NEW.game, OLD.game), coalesce(NEW.item_id, OLD.item_id), did,
          nullif(left(current_setting('quizball.content_actor', true), 120), ''), nullif(left(current_setting('quizball.content_reason', true), 500), ''),
          md5(CASE WHEN did IN ('switched_off', 'removed', 'rewritten') THEN OLD.payload ELSE NEW.payload END::text));
  RETURN NULL;
END;
$$;
ALTER TABLE public.content_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_check_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_pending ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.content_checks, public.content_changes, public.content_check_runs, public.content_pending FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.log_content_change() FROM PUBLIC;

-- One round: the same questions, given to both checkers.
CREATE TABLE harness.content_rounds (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number      integer GENERATED ALWAYS AS IDENTITY,
  game        text NOT NULL,
  -- checking: the agents are at work · done · held: too much was turned down at once, a person looks · failed
  status      text NOT NULL DEFAULT 'checking' CHECK (status IN ('checking', 'done', 'held', 'failed')),
  -- [{id, hash, order, candidate?}]: what was asked, in what order the options were shown, and for a new question all of it
  asked       jsonb NOT NULL CHECK (jsonb_typeof(asked) = 'array'),
  -- {confirmed, switchedOff, added, turnedDown, secondLook}
  result      jsonb,
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX harness_content_rounds_recent ON harness.content_rounds (game, created_at DESC);
CREATE UNIQUE INDEX harness_content_rounds_one_open ON harness.content_rounds (game) WHERE status = 'checking';

CREATE TABLE harness.content_round_answers (
  round_id  uuid NOT NULL REFERENCES harness.content_rounds(id) ON DELETE CASCADE,
  checker   text NOT NULL,
  model     text,
  items     jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array'),
  saved_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (round_id, checker)
);
ALTER TABLE harness.content_rounds ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.content_round_answers ENABLE ROW LEVEL SECURITY;

ALTER TABLE harness.jobs ADD COLUMN content_round_id uuid REFERENCES harness.content_rounds(id) ON DELETE CASCADE;
-- A checker job belongs to a round, and only a checker job does (NOT VALID: validated by 20261221140000).
ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_content_round CHECK ((kind = 'content_check') = (content_round_id IS NOT NULL)) NOT VALID;
-- Its indexes on harness.jobs are built without blocking the queue, each alone in its file (20261221120100, 20261221120200).

-- The kinds and targets a job may have are added to what is there (another release may have added its own).
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  IF kinds IS NULL OR target IS NULL THEN RAISE EXCEPTION 'harness.jobs is missing its kind or target rule'; END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  -- NOT VALID: no scan of the jobs under this lock (the rules only got wider); 20261221140000 validates them.
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK ((%s) OR kind = ''content_check'') NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK ((%s) OR content_round_id IS NOT NULL) NOT VALID', target);
END $$;

-- Saves what one checker found, but only from the job that still holds its lease on a round still being checked.
CREATE FUNCTION harness.content_check_done(p_job uuid, p_token uuid, p_run uuid, p_items jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  p_model text;
BEGIN
  -- The round is locked before the job, as the backend does when it gives a round up: the other way round they could deadlock.
  PERFORM 1 FROM harness.content_rounds WHERE id = (SELECT content_round_id FROM harness.jobs WHERE id = p_job AND kind = 'content_check') AND status = 'checking' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND kind = 'content_check' FOR UPDATE;
  -- The lease is read only once both locks are held, against the wall clock (now() is when the transaction began).
  IF NOT FOUND OR j.status <> 'running' OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until <= clock_timestamp() OR j.content_round_id IS NULL THEN
    RETURN false;
  END IF;
  -- The model is the one of the run that wrote this answer: a run of this job and agent that succeeded and began in
  -- this attempt (each claim stamps started_at), never a name the caller sends or a failed or earlier attempt's run.
  SELECT r.model INTO p_model FROM harness.runs r
   WHERE r.id = p_run AND r.job_id = p_job AND r.agent_slug = j.agent_slug AND r.status = 'succeeded' AND r.started_at >= j.started_at;
  IF p_model IS NULL THEN RETURN false; END IF;
  INSERT INTO harness.content_round_answers (round_id, checker, model, items)
  VALUES (j.content_round_id, j.input->>'checker', left(p_model, 80), p_items)
  ON CONFLICT (round_id, checker) DO NOTHING;
  IF FOUND THEN RETURN true; END IF;
  -- Already answered: the same answer from the same model sent again is fine, anything else is not saved.
  RETURN EXISTS (SELECT 1 FROM harness.content_round_answers WHERE round_id = j.content_round_id AND checker = j.input->>'checker' AND items = p_items AND model IS NOT DISTINCT FROM left(p_model, 80));
END;
$$;
REVOKE ALL ON FUNCTION harness.content_check_done(uuid, uuid, uuid, jsonb) FROM PUBLIC;

-- Two checkers of different model families. Neither has a stand-in from the other's family: when one cannot work the
-- round waits. (The team "checking" is for Codex only, by its own rule, so the Claude one sits with "foundation".)
INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
SELECT 'answer-checker-codex', 'Answer Checker (Codex)', 'checking',
       'Answers our own questions without seeing our answer, with a page as proof where it is not sure. One of two: a question stays live only when both agree with us.',
       provider, model, effort, primary_account, fallback_accounts, 60, 540000
  FROM harness.agents WHERE slug = 'fact-checker'
ON CONFLICT (slug) DO UPDATE SET status = 'active';   -- paused by this migration's rollback
INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
VALUES ('answer-checker-claude', 'Answer Checker (Claude)', 'foundation',
        'Answers our own questions without seeing our answer, with a page as proof where it is not sure. One of two: a question stays live only when both agree with us.',
        'claude', 'claude-opus-5-5', NULL, 'claude-premium-3',
        ARRAY['claude-premium-4', 'claude-premium-5', 'claude-premium-2', 'claude-premium-1', 'claude-ultra'], 60, 540000)
ON CONFLICT (slug) DO UPDATE SET status = 'active';   -- paused by this migration's rollback

INSERT INTO harness.policies (key, value, note) VALUES
  -- Starts off: it is switched on from the Kick Off page once the workers that know this job are running.
  ('content_check.zone_match.on', 'false'::jsonb, 'Kick Off: whether questions are checked again every day.'),
  ('content_check.zone_match.per_day', '200'::jsonb, 'Kick Off: how many questions two agents look at each day, new ones included.')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON public.content_checks, public.content_changes, public.content_check_runs, public.content_pending, harness.content_rounds, harness.content_round_answers TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.content_check_done(uuid, uuid, uuid, jsonb) TO service_role';
  END IF;
END $$;

-- Last: the lock these take on room_pool (it blocks writes to the pool) is held only until the commit just after.
CREATE TRIGGER room_pool_log_insert AFTER INSERT ON public.room_pool
  FOR EACH ROW WHEN (NEW.game = 'zone_match') EXECUTE FUNCTION public.log_content_change();
CREATE TRIGGER room_pool_log_update AFTER UPDATE ON public.room_pool
  FOR EACH ROW WHEN (NEW.game = 'zone_match') EXECUTE FUNCTION public.log_content_change();
CREATE TRIGGER room_pool_log_delete AFTER DELETE ON public.room_pool
  FOR EACH ROW WHEN (OLD.game = 'zone_match') EXECUTE FUNCTION public.log_content_change();

NOTIFY pgrst, 'reload schema';
