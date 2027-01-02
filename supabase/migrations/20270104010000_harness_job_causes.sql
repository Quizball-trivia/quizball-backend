-- A job of the data server that gave up: one AI reads the end of its log and writes cause and mend in plain words
-- (harness.job-causes.ts). It only reads; nothing is changed by it. Private.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.job_causes (
  -- The failed run, as systemd names it: the same failure is read once.
  id          text PRIMARY KEY CHECK (id ~ '^[a-f0-9]{16,40}$'),
  unit        text NOT NULL CHECK (unit ~ '^[a-z0-9][a-z0-9-]{1,79}$'),
  job_id      uuid REFERENCES harness.jobs (id) ON DELETE SET NULL,
  cause       text CHECK (char_length(cause) BETWEEN 1 AND 130),
  mend        text CHECK (char_length(mend) BETWEEN 1 AND 130),
  model       text,
  asked_at    timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  CONSTRAINT job_causes_whole CHECK ((cause IS NULL) = (mend IS NULL) AND (cause IS NULL) = (answered_at IS NULL))
);
CREATE INDEX harness_job_causes_asked ON harness.job_causes (asked_at);
CREATE INDEX harness_job_causes_job ON harness.job_causes (job_id) WHERE job_id IS NOT NULL;
ALTER TABLE harness.job_causes ENABLE ROW LEVEL SECURITY;

-- As in 20261230110000: the rules only get wider, and 20270104010100 validates them.
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  IF kinds IS NULL OR target IS NULL THEN RAISE EXCEPTION 'harness.jobs is missing its kind or target rule'; END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK ((%s) OR kind = ''job_cause'') NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK ((%s) OR (kind = ''job_cause'' AND input ? ''log'')) NOT VALID', target);
END $$;

-- What a log, or a sentence about it, may not keep: keys, passwords, connection strings, addresses, emails and long quoted
-- texts. The data server takes secrets out before it sends a log; this is the second time.
CREATE FUNCTION harness.job_clean(t text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE STRICT
SET search_path = pg_temp
AS $$
DECLARE
  hide text;
BEGIN
  FOREACH hide IN ARRAY ARRAY[
    $re$-{5}BEGIN[A-Z ]*PRIVATE KEY-{5}[A-Za-z0-9+/=\s\\]*(-{5}END[A-Z ]*-{5})?$re$,
    $re$[a-z][a-z0-9+.-]*://[^\s"'<>]+$re$,
    $re$[[:alnum:]._%+-]+@[[:alnum:].-]+\.[a-z]{2,}$re$,
    $re$\ybearer\s+\S+|\ybasic\s+[A-Za-z0-9+/]{16,}={0,2}$re$,
    $re$[[:alnum:]_-]*(token|secret|password|passwd|pwd|credential|api[_-]?key|[_-]key|\ykey|authorization|cookie)s?(_[[:alnum:]_]+)?["']?\s*[=:]\s*("[^"]*"|'[^']*'|[^\s,;&]+)$re$,
    $re$\y(eyJ|sk-|sk_|ghp_|gho_|ghs_|github_pat_|phc_|phx_|xox[a-z]-|sb_secret_|AKIA|AIza)[A-Za-z0-9_.+/=-]{8,}$re$,
    $re$\y(bot)?[0-9]{8,12}:[A-Za-z0-9_-]{30,}$re$,
    $re$\y[a-f0-9]{32,}\y|[A-Za-z0-9+/_]{40,}={0,2}$re$,
    -- With hyphens only when 20 stand unbroken among them: names of files and units, and dates, are short words.
    $re$\y(?=[A-Za-z0-9_-]{40})([A-Za-z0-9]{0,19}[_-])*[A-Za-z0-9]{20}[A-Za-z0-9_-]*$re$,
    $re$\y([0-9]{1,3}\.){3}[0-9]{1,3}\y|([0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}|([0-9a-f]{1,4}:)+:([0-9a-f]{1,4}(:[0-9a-f]{1,4})*)?$re$,
    $re$[a-z0-9.-]*\.(supabase\.(co|com)|rlwy\.net|railway\.(app|internal))[^\s"']*$re$,
    $re$"[^"\n]{80,}"|`[^`\n]{80,}`|“[^”\n]{80,}”|«[^»\n]{80,}»$re$
  ] LOOP
    t := regexp_replace(t, hide, '***', 'gi');
  END LOOP;
  -- A single quote opens a quotation only after a space or a sign, never inside a word (don't).
  RETURN regexp_replace(t, $re$(^|[\s(\[{=:,])'[^'\n]{80,}'$re$, '\1***', 'g');
END;
$$;
REVOKE ALL ON FUNCTION harness.job_clean(text) FROM PUBLIC;

-- Saves what the AI said, and only while the job still holds its lease.
CREATE FUNCTION harness.job_cause_done(p_job uuid, p_token uuid, p_run uuid, p_cause text, p_mend text)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  p_model text;
BEGIN
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND kind = 'job_cause' FOR UPDATE;
  IF NOT FOUND OR j.status <> 'running' OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until <= clock_timestamp() THEN RETURN false; END IF;
  SELECT r.model INTO p_model FROM harness.runs r
   WHERE r.id = p_run AND r.job_id = p_job AND r.agent_slug = j.agent_slug AND r.status = 'succeeded' AND r.started_at >= j.started_at;
  IF p_model IS NULL OR coalesce(trim(p_cause), '') = '' OR coalesce(trim(p_mend), '') = '' THEN RETURN false; END IF;
  -- Cleaned before they are cut: half a key no longer looks like one.
  UPDATE harness.job_causes SET cause = left(harness.job_clean(trim(p_cause)), 130), mend = left(harness.job_clean(trim(p_mend)), 130), model = left(p_model, 80), answered_at = now() WHERE job_id = p_job AND answered_at IS NULL;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION harness.job_cause_done(uuid, uuid, uuid, text, text) FROM PUBLIC;

-- Its accounts are listed by name: those of the other readers include seats it may not use.
INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
SELECT 'job-doctor', 'Job Doctor', a.team, 'Reads the end of the log when a job of the data server gave up, and says in plain words what broke and how to mend it. It changes nothing.',
       a.provider, 'claude-opus-5-6', NULL, 'claude-premium-2', ARRAY['claude-premium-5', 'claude-ultra'], 1, 540000
  FROM harness.agents a WHERE a.slug = 'refusal-reader-claude'
ON CONFLICT (slug) DO UPDATE SET status = 'active';   -- paused by this migration's rollback
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM harness.agents WHERE slug = 'job-doctor') THEN RAISE EXCEPTION 'The refusal readers are not here, so the Job Doctor has no team to join'; END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('causes.on', 'false'::jsonb, 'Jobs of the data server that gave up: whether an AI reads the end of their log.'),
  ('causes.per_day', '12'::jsonb, 'Jobs of the data server that gave up: how many logs are read in 24 hours.')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.job_causes TO service_role;
    GRANT EXECUTE ON FUNCTION harness.job_cause_done(uuid, uuid, uuid, text, text), harness.job_clean(text) TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
