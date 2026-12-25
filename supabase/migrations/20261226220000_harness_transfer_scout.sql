-- The Transfer Scout (harness.transfer-scout.ts): an agent reads the sites that write about transfers several times a day,
-- and looks whether a footballer who changed club has played for the new one. What it finds goes to the football database
-- the next morning; nothing here changes a game by itself.
SET LOCAL lock_timeout = '3s';

-- One row a move: a footballer and the club he joins.
CREATE TABLE harness.transfer_news (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key          text NOT NULL UNIQUE,                       -- season, name, club and country without accents and signs
  season       integer NOT NULL,                           -- the one he plays for the club: 2026 is 2026/27
  name         text NOT NULL,
  born         integer,
  from_club    text NOT NULL DEFAULT '',
  from_country text NOT NULL DEFAULT '',
  to_club      text NOT NULL,
  to_country   text NOT NULL DEFAULT '',
  kind         text NOT NULL CHECK (kind IN ('move', 'loan', 'back')),
  day          date,
  -- [{site, url, official, counts}]: pages our own code opened and found both names on.
  sources      jsonb NOT NULL CHECK (jsonb_typeof(sources) = 'array'),
  state        text NOT NULL CHECK (state IN ('one_site', 'confirmed')),
  -- His line in harness.transfers, once the football database has found out who he is; else why it has not.
  transfer_id  text,
  unmatched    text NOT NULL DEFAULT '',
  first_seen   timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX harness_transfer_news_seen ON harness.transfer_news (first_seen DESC);
ALTER TABLE harness.transfer_news ENABLE ROW LEVEL SECURITY;

-- Year of birth, so that a reader knows which of two footballers of one name is meant.
ALTER TABLE harness.transfers ADD COLUMN born integer;

-- One job each: a group of sites read, or some footballers looked up.
CREATE TABLE harness.transfer_rounds (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         text NOT NULL CHECK (kind IN ('news', 'played')),
  part         text NOT NULL,                              -- the group of sites, or which of the two readers
  asked        jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(asked) = 'array'),
  answer       jsonb,
  job_id       uuid REFERENCES harness.jobs (id) ON DELETE SET NULL,
  state        text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'done', 'lost')),
  result       jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(result) = 'object'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  settled_at   timestamptz
);
CREATE INDEX harness_transfer_rounds_part ON harness.transfer_rounds (kind, part, created_at DESC);
CREATE INDEX harness_transfer_rounds_open ON harness.transfer_rounds (job_id) WHERE state = 'open';
ALTER TABLE harness.transfer_rounds ENABLE ROW LEVEL SECURITY;

-- What each of the two readers last said about a footballer: has he played for his new club?
CREATE TABLE harness.transfer_played (
  season       integer NOT NULL,
  transfer_id  text NOT NULL,
  reader       text NOT NULL CHECK (reader IN ('first', 'second')),
  model        text NOT NULL,
  played       text NOT NULL CHECK (played IN ('yes', 'no', 'unsure')),
  league       text NOT NULL CHECK (league IN ('yes', 'no', 'unsure')),
  match        text NOT NULL DEFAULT '',
  url          text NOT NULL DEFAULT '',
  at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (season, transfer_id, reader)
);
ALTER TABLE harness.transfer_played ENABLE ROW LEVEL SECURITY;

-- As in 20261226203000: the rules only get wider, and 20261226220100 validates them.
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  IF kinds IS NULL OR target IS NULL THEN RAISE EXCEPTION 'harness.jobs is missing its kind or target rule'; END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK ((%s) OR kind IN (''transfer_news'', ''transfer_played'')) NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK ((%s) OR (starts_with(kind, ''transfer_'') AND input ? ''round'')) NOT VALID', target);
END $$;

-- Hands in what an agent found, and only while the job still holds its lease.
CREATE FUNCTION harness.transfer_done(p_job uuid, p_token uuid, p_run uuid, p_answer jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  p_model text;
BEGIN
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND starts_with(kind, 'transfer_') FOR UPDATE;
  IF NOT FOUND OR j.status <> 'running' OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until <= clock_timestamp() THEN RETURN false; END IF;
  SELECT r.model INTO p_model FROM harness.runs r
   WHERE r.id = p_run AND r.job_id = p_job AND r.agent_slug = j.agent_slug AND r.status = 'succeeded' AND r.started_at >= j.started_at;
  IF p_model IS NULL OR jsonb_typeof(p_answer) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  UPDATE harness.transfer_rounds SET answer = p_answer || jsonb_build_object('model', left(p_model, 80)) WHERE job_id = p_job AND state = 'open';
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION harness.transfer_done(uuid, uuid, uuid, jsonb) FROM PUBLIC;

INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
SELECT 'transfer-scout', 'Transfer Scout', 'foundation', 'Reads the sites that write about transfers several times a day and hands in every move that is done, with pages as proof. Then looks whether the footballer has played for his new club, so that our games count him there.',
       'claude', 'claude-sonnet-5-6', NULL, c.primary_account, c.fallback_accounts, 90, 660000
  FROM harness.agents c WHERE c.slug = 'answer-checker-claude'
ON CONFLICT (slug) DO UPDATE SET status = 'active';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM harness.agents WHERE slug = 'transfer-scout') THEN RAISE EXCEPTION 'answer-checker-claude is not here, so the Transfer Scout has no account to start from'; END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('transfers.on', 'false'::jsonb, 'Transfer Scout: whether it reads the transfer sites and looks who has played for his new club.'),
  ('transfers.per_day', '5'::jsonb, 'Transfer Scout: how many times a day it reads the sites while a transfer window is open. Between windows it reads them twice at most.')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.transfer_news, harness.transfer_rounds, harness.transfer_played TO service_role;
    GRANT EXECUTE ON FUNCTION harness.transfer_done(uuid, uuid, uuid, jsonb) TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
