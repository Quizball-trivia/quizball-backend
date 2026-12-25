-- The Daily questions maker (harness.daily-types.ts): each day some of the drafts that wait for the Daily Challenges are
-- judged, answered blind, checked on web pages, written in every language and read once more. Only what passes all of it
-- is published. One row per question taken: where it stands, what was said of it, and what is needed to put it back. Private.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.type_drafts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id  uuid NOT NULL REFERENCES public.questions (id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('career_path', 'true_false', 'countdown_list', 'high_low', 'imposter_multi_select', 'clue_chain', 'put_in_order')),
  -- judge → answer → facts → write → read → ready → published. "dropped": it came to nothing and may come back; "undone": a person took it out.
  state        text NOT NULL DEFAULT 'judge' CHECK (state IN ('judge', 'answer', 'facts', 'write', 'read', 'ready', 'published', 'refused', 'dropped', 'undone')),
  -- What the question says and what is right in it: only other words make a refused one new.
  words        text NOT NULL,
  -- When its words were last compared with these.
  seen_at      timestamptz NOT NULL DEFAULT now(),
  before       jsonb NOT NULL CHECK (jsonb_typeof(before) = 'object'),
  after        jsonb CHECK (jsonb_typeof(after) = 'object'),
  -- What each step said, with its model and pages.
  said         jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(said) = 'object'),
  -- What the agent of the open job handed in, until the server has read it.
  answer       jsonb,
  job_id       uuid REFERENCES harness.jobs (id) ON DELETE SET NULL,
  -- Answers of this step that settled nothing, and jobs of it that came to nothing.
  tries        smallint NOT NULL DEFAULT 0,
  lost         smallint NOT NULL DEFAULT 0,
  reason       text NOT NULL DEFAULT '',
  -- The rows it got in the partners' pool. NULL: not looked at yet.
  partner      jsonb CHECK (jsonb_typeof(partner) = 'array'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  undone_by    text
);
CREATE UNIQUE INDEX harness_type_drafts_open ON harness.type_drafts (question_id) WHERE state IN ('judge', 'answer', 'facts', 'write', 'read', 'ready', 'published');
CREATE INDEX harness_type_drafts_question ON harness.type_drafts (question_id, created_at DESC);
CREATE INDEX harness_type_drafts_state ON harness.type_drafts (state, updated_at DESC);
CREATE INDEX harness_type_drafts_day ON harness.type_drafts (created_at);
CREATE INDEX harness_type_drafts_job ON harness.type_drafts (job_id) WHERE job_id IS NOT NULL;
ALTER TABLE harness.type_drafts ENABLE ROW LEVEL SECURITY;

-- As in 20261225120000: the rules only get wider, and 20261226190100 validates them.
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  IF kinds IS NULL OR target IS NULL THEN RAISE EXCEPTION 'harness.jobs is missing its kind or target rule'; END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK ((%s) OR kind IN (''types_judge'', ''types_answer'', ''types_facts'', ''types_write'', ''types_read'')) NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK ((%s) OR (starts_with(kind, ''types_'') AND input ? ''items'')) NOT VALID', target);
END $$;

-- Hands in what an agent said of the questions of its job, and only while the job still holds its lease. Which questions
-- those are is read from the rows that wait for this job, never from the caller. The server decides what the answers mean.
CREATE FUNCTION harness.types_done(p_job uuid, p_token uuid, p_run uuid, p_items jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  p_model text;
BEGIN
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND starts_with(kind, 'types_') FOR UPDATE;
  IF NOT FOUND OR j.status <> 'running' OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until <= clock_timestamp() THEN RETURN false; END IF;
  SELECT r.model INTO p_model FROM harness.runs r
   WHERE r.id = p_run AND r.job_id = p_job AND r.agent_slug = j.agent_slug AND r.status = 'succeeded' AND r.started_at >= j.started_at;
  IF p_model IS NULL OR jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  UPDATE harness.type_drafts d SET answer = a.item || jsonb_build_object('model', left(p_model, 80)), updated_at = now()
    FROM jsonb_array_elements(p_items) AS a(item)
   WHERE d.job_id = p_job AND d.state = substr(j.kind, 7) AND d.id::text = a.item ->> 'id';
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION harness.types_done(uuid, uuid, uuid, jsonb) FROM PUBLIC;

INSERT INTO harness.policies (key, value, note) VALUES
  ('types.on', 'false'::jsonb, 'Daily questions maker: whether it takes waiting drafts of the Daily Challenges each day, checks them and publishes the good ones.'),
  ('types.per_day', '40'::jsonb, 'Daily questions maker: how many drafts it looks at each day.'),
  ('types.partner', 'false'::jsonb, 'Daily questions maker: whether what it publishes also goes into the partner games, where it fits one of them.')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.type_drafts TO service_role;
    GRANT EXECUTE ON FUNCTION harness.types_done(uuid, uuid, uuid, jsonb) TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
