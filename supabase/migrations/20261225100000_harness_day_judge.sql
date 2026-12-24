-- The Day Judge: an AI editor reads every day a script made (harness.days.judge.ts) before it is stored. A day with a
-- puzzle no fan would enjoy, or one that looks untrue, is made again. Players never get a day nobody has read.
SET LOCAL lock_timeout = '3s';

-- One reading: the days a script made, given to the judge together.
CREATE TABLE harness.day_readings (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number      integer GENERATED ALWAYS AS IDENTITY,
  game        text NOT NULL,
  -- reading: the judge is at work · done · failed: no answer came, the days are made again
  status      text NOT NULL DEFAULT 'reading' CHECK (status IN ('reading', 'done', 'failed')),
  -- [{day, row?, version?, items: [{key, text, said?}]}]; the row itself (what would be stored) stays only for a day that
  -- is made again and keeps its good puzzles
  made        jsonb NOT NULL CHECK (jsonb_typeof(made) = 'array'),
  -- the stored days and room questions the days were made against, as one hash: another one when the answer comes means look again
  seen        text NOT NULL DEFAULT '',
  -- [{id, verdict, reasons, right, doubt, why}]
  answer      jsonb CHECK (jsonb_typeof(answer) = 'array'),
  model       text,
  -- {stored: [day], kept: [], changed?, again: [{day, key, text, reasons, doubt, why}]}
  result      jsonb,
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX harness_day_readings_recent ON harness.day_readings (game, created_at DESC);
CREATE UNIQUE INDEX harness_day_readings_one_open ON harness.day_readings (game) WHERE status = 'reading';
ALTER TABLE harness.day_readings ENABLE ROW LEVEL SECURITY;

-- The kinds and targets a job may have are added to what is there. NOT VALID: no scan of the jobs under this lock
-- (the rules only get wider); 20261225100100 validates them.
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  IF kinds IS NULL OR target IS NULL THEN RAISE EXCEPTION 'harness.jobs is missing its kind or target rule'; END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK ((%s) OR kind = ''day_judge'') NOT VALID', kinds);
  -- A judge's job names its reading in its input.
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK ((%s) OR (kind = ''day_judge'' AND input ? ''reading'')) NOT VALID', target);
END $$;

-- Saves what the judge said, but only from the job that still holds its lease on a reading still open.
CREATE FUNCTION harness.day_judge_done(p_job uuid, p_token uuid, p_run uuid, p_items jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  reading uuid := (SELECT (input ->> 'reading')::uuid FROM harness.jobs WHERE id = p_job AND kind = 'day_judge');
  p_model text;
BEGIN
  -- The reading is locked before the job, as the backend does when it gives a reading up.
  PERFORM 1 FROM harness.day_readings WHERE id = reading AND status = 'reading' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND kind = 'day_judge' FOR UPDATE;
  -- The lease is read once both locks are held, against the wall clock (now() is when the transaction began).
  IF NOT FOUND OR j.status <> 'running' OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until <= clock_timestamp() THEN RETURN false; END IF;
  -- The model is the one of the run that gave this answer, never a name the caller sends.
  SELECT r.model INTO p_model FROM harness.runs r
   WHERE r.id = p_run AND r.job_id = p_job AND r.agent_slug = j.agent_slug AND r.status = 'succeeded' AND r.started_at >= j.started_at;
  IF p_model IS NULL THEN RETURN false; END IF;
  UPDATE harness.day_readings SET answer = p_items, model = left(p_model, 80) WHERE id = reading AND answer IS NULL;
  -- Already answered: the same answer sent again is fine.
  RETURN FOUND OR EXISTS (SELECT 1 FROM harness.day_readings WHERE id = reading AND answer = p_items);
END;
$$;
REVOKE ALL ON FUNCTION harness.day_judge_done(uuid, uuid, uuid, jsonb) FROM PUBLIC;

-- "foundation": the team "checking" is for Codex only, by its own rule. No stand-in from another maker is needed: what
-- it reads was made by a script, so any model is independent of it.
INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
SELECT 'day-judge', 'Day Judge', 'foundation',
       'Reads every day a script made before players can get it. A puzzle no fan would enjoy, or one that looks untrue, is thrown out and the day is made again.',
       'claude', 'claude-opus-5-6', NULL, primary_account, fallback_accounts, 4, 540000
  FROM harness.agents WHERE slug = 'answer-checker-claude'
ON CONFLICT (slug) DO UPDATE SET status = 'active';   -- paused by this migration's rollback
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM harness.agents WHERE slug = 'day-judge') THEN RAISE EXCEPTION 'answer-checker-claude is not here, so the Day Judge has no accounts to start from'; END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('days.shared-player.judge', 'true'::jsonb, 'Played for Both: the Day Judge reads every day before it is stored. Off = days are stored as the script made them.'),
  ('days.dato-falso.judge', 'true'::jsonb, 'Odd One Out: the Day Judge reads every day before it is stored. Off = days are stored as the script made them.'),
  ('days.conexiones.judge', 'true'::jsonb, 'Connections: the Day Judge reads every day before it is stored. Off = days are stored as the script made them.'),
  ('days.buscaminas.judge', 'true'::jsonb, 'Minesweeper: the Day Judge reads every day before it is stored. Off = days are stored as the script made them.')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.day_readings TO service_role;
    GRANT EXECUTE ON FUNCTION harness.day_judge_done(uuid, uuid, uuid, jsonb) TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
