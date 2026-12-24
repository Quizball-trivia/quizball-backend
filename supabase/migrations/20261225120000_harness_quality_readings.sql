-- The Quality Reader: an AI editor reads a part of what every game asks each day and says whether a fan would enjoy it
-- (harness.quality.ts). Nothing leaves a game because of it: HQ shows what it said, and people decide. Private.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.quality_readings (
  game        text NOT NULL CHECK (char_length(game) BETWEEN 1 AND 40),
  shelf       text NOT NULL CHECK (char_length(shelf) BETWEEN 1 AND 40),
  item_id     text NOT NULL CHECK (char_length(item_id) BETWEEN 1 AND 200),
  -- The item as it was read: another title now means it has not been read.
  item_group  text NOT NULL DEFAULT '',
  title       text NOT NULL,
  lines       jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(lines) = 'array'),
  tags        text[] NOT NULL DEFAULT '{}',
  made_by     text NOT NULL DEFAULT '',
  verdict     text NOT NULL CHECK (verdict IN ('good', 'medium', 'bad')),
  reasons     text[] NOT NULL DEFAULT '{}',
  -- Of 100 fans, how many would get it right.
  right_share smallint CHECK (right_share BETWEEN 0 AND 100),
  -- What looks untrue in it; empty when nothing does. A person or a checker has to look.
  doubt       text NOT NULL DEFAULT '',
  why         text NOT NULL DEFAULT '',
  model       text NOT NULL,
  read_at     timestamptz NOT NULL DEFAULT now(),
  -- It is not in the game any more: kept, in case it comes back, and not counted.
  gone        boolean NOT NULL DEFAULT false,
  PRIMARY KEY (game, shelf, item_id)
);
CREATE INDEX harness_quality_readings_said ON harness.quality_readings (game, verdict, read_at DESC);
ALTER TABLE harness.quality_readings ENABLE ROW LEVEL SECURITY;

-- As in 20261225100000: the rules only get wider, and 20261225120100 validates them.
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  IF kinds IS NULL OR target IS NULL THEN RAISE EXCEPTION 'harness.jobs is missing its kind or target rule'; END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK ((%s) OR kind = ''quality_read'') NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK ((%s) OR (kind = ''quality_read'' AND input ? ''items'')) NOT VALID', target);
END $$;

-- Saves what the reader said about the items of its job, and only while the job still holds its lease. The items come
-- from the job itself, never from the caller.
CREATE FUNCTION harness.quality_read_done(p_job uuid, p_token uuid, p_run uuid, p_items jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  p_model text;
BEGIN
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND kind = 'quality_read' FOR UPDATE;
  IF NOT FOUND OR j.status <> 'running' OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until <= clock_timestamp() THEN RETURN false; END IF;
  SELECT r.model INTO p_model FROM harness.runs r
   WHERE r.id = p_run AND r.job_id = p_job AND r.agent_slug = j.agent_slug AND r.status = 'succeeded' AND r.started_at >= j.started_at;
  IF p_model IS NULL THEN RETURN false; END IF;
  INSERT INTO harness.quality_readings (game, shelf, item_id, item_group, title, lines, tags, made_by, verdict, reasons, right_share, doubt, why, model)
  SELECT j.input ->> 'game', j.input ->> 'shelf', g ->> 'id', coalesce(g ->> 'group', ''), g ->> 'title', coalesce(g -> 'lines', '[]'),
         ARRAY(SELECT jsonb_array_elements_text(coalesce(g -> 'tags', '[]'))), coalesce(g ->> 'madeBy', ''),
         a ->> 'verdict', ARRAY(SELECT jsonb_array_elements_text(coalesce(a -> 'reasons', '[]'))), (a ->> 'right')::smallint,
         coalesce(a ->> 'doubt', ''), coalesce(a ->> 'why', ''), left(p_model, 80)
    FROM jsonb_array_elements(j.input -> 'items') AS g JOIN jsonb_array_elements(p_items) AS a ON a ->> 'id' = g ->> 'id'
  ON CONFLICT (game, shelf, item_id) DO UPDATE SET item_group = excluded.item_group, title = excluded.title, lines = excluded.lines, tags = excluded.tags, made_by = excluded.made_by,
    verdict = excluded.verdict, reasons = excluded.reasons, right_share = excluded.right_share, doubt = excluded.doubt, why = excluded.why, model = excluded.model, read_at = now(), gone = false;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION harness.quality_read_done(uuid, uuid, uuid, jsonb) FROM PUBLIC;

INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
SELECT 'quality-reader', 'Quality Reader', 'foundation',
       'Reads a part of what every game asks each day and says whether a fan would enjoy it, why not, and what looks untrue. HQ shows it; nothing leaves a game because of it.',
       'claude', 'claude-opus-5-6', NULL, primary_account, fallback_accounts, 4, 540000
  FROM harness.agents WHERE slug = 'answer-checker-claude'
ON CONFLICT (slug) DO UPDATE SET status = 'active';   -- paused by this migration's rollback
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM harness.agents WHERE slug = 'quality-reader') THEN RAISE EXCEPTION 'answer-checker-claude is not here, so the Quality Reader has no accounts to start from'; END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('quality.on', 'false'::jsonb, 'Quality Reader: whether it reads a part of what every game asks each day.'),
  ('quality.per_day', '8'::jsonb, 'Quality Reader: how many times a day it reads. Each time it reads about twenty questions of one game, the longest unread first.')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.quality_readings TO service_role;
    GRANT EXECUTE ON FUNCTION harness.quality_read_done(uuid, uuid, uuid, jsonb) TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
