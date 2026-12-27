-- The Doubt Checker (harness.doubts.ts): every doubt the Quality Reader writes is looked up on the web by two AIs of
-- different makers. Both say it is fine: the doubt is closed. Both say it is wrong: it is repaired or taken out. Else a
-- second, stricter round, and after that a person. Private.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.doubt_checks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  game        text NOT NULL CHECK (char_length(game) BETWEEN 1 AND 40),
  shelf       text NOT NULL CHECK (char_length(shelf) BETWEEN 1 AND 40),
  item_id     text NOT NULL CHECK (char_length(item_id) BETWEEN 1 AND 200),
  title       text NOT NULL,
  -- The reader's word, and which reading of the item it is from.
  doubt       text NOT NULL CHECK (doubt <> ''),
  read_at     timestamptz NOT NULL,
  -- The item as it was read (a hash): the same doubt about the same text is not asked twice.
  words       text NOT NULL,
  -- The whole item as the two AIs got it: with any other text their word does not count.
  item        text NOT NULL,
  round       smallint NOT NULL DEFAULT 1 CHECK (round BETWEEN 1 AND 2),
  -- checking: the AIs have it. wrong: both say so, and it waits to be repaired or taken out. fine, fixed: settled.
  -- late: its day has begun or is over, so nothing can be changed. person: somebody has to decide. maker: on the list of the program that makes the board (Darts 501). dropped: it came to nothing and is asked again.
  state       text NOT NULL DEFAULT 'checking' CHECK (state IN ('checking', 'wrong', 'fine', 'fixed', 'late', 'person', 'maker', 'dropped')),
  -- What each said, of both rounds.
  opinions    jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(opinions) = 'array'),
  -- In plain words: what was done, or why a person has to look.
  note        text NOT NULL DEFAULT '' CHECK (char_length(note) <= 1000),
  -- What was changed, with all it takes to change it back.
  fix         jsonb CHECK (jsonb_typeof(fix) = 'object'),
  -- The person who had the last word.
  decided_by  text,
  -- A server is changing the game for it: nobody else touches it until then.
  busy_until  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  round_at    timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX harness_doubt_checks_item ON harness.doubt_checks (game, shelf, item_id, created_at DESC);
CREATE INDEX harness_doubt_checks_at ON harness.doubt_checks (created_at);
-- One at a time for an item, whatever two servers do.
CREATE UNIQUE INDEX harness_doubt_checks_open ON harness.doubt_checks (game, shelf, item_id) WHERE state IN ('checking', 'wrong');
ALTER TABLE harness.doubt_checks ENABLE ROW LEVEL SECURITY;

-- As in 20261228130000: the rules only get wider, and 20261230110100 validates them.
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  IF kinds IS NULL OR target IS NULL THEN RAISE EXCEPTION 'harness.jobs is missing its kind or target rule'; END IF;
  ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind, DROP CONSTRAINT harness_jobs_target;
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK ((%s) OR kind = ''doubt_check'') NOT VALID', kinds);
  EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK ((%s) OR (kind = ''doubt_check'' AND input ? ''check'')) NOT VALID', target);
END $$;

-- Saves what one of the two said, and only while the job still holds its lease and its check is in the same round.
CREATE FUNCTION harness.doubt_check_done(p_job uuid, p_token uuid, p_run uuid, p_items jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  p_model text;
BEGIN
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND kind = 'doubt_check' FOR UPDATE;
  IF NOT FOUND OR j.status <> 'running' OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until <= clock_timestamp() THEN RETURN false; END IF;
  SELECT r.model INTO p_model FROM harness.runs r
   WHERE r.id = p_run AND r.job_id = p_job AND r.agent_slug = j.agent_slug AND r.status = 'succeeded' AND r.started_at >= j.started_at;
  IF p_model IS NULL OR jsonb_typeof(p_items) IS DISTINCT FROM 'object' OR coalesce(p_items ->> 'verdict', '') NOT IN ('fine', 'wrong', 'unsure') THEN RETURN false; END IF;
  UPDATE harness.doubt_checks c
     SET opinions = c.opinions || jsonb_build_array(p_items || jsonb_build_object('round', c.round, 'agent', j.agent_slug, 'model', left(p_model, 80), 'at', now())), updated_at = now()
   WHERE c.id = (j.input ->> 'check')::uuid AND c.state = 'checking' AND c.round = (j.input ->> 'round')::int
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(c.opinions) o WHERE o ->> 'agent' = j.agent_slug AND (o ->> 'round')::int = c.round);
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION harness.doubt_check_done(uuid, uuid, uuid, jsonb) FROM PUBLIC;

INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, alt_model, primary_account, fallback_accounts, max_turns, timeout_ms)
SELECT v.slug, v.name, a.team, v.description, a.provider, a.model, v.effort, a.alt_model, a.primary_account, a.fallback_accounts, 60, 540000
  FROM (VALUES
    -- Medium costs half of high, and in the trial on real doubts no plain mistake was lost by it.
    ('doubt-checker-codex', 'Doubt Checker (Codex)', 'answer-checker-codex', 'medium',
     'Looks up on the web what the Quality Reader found untrue, when the first Doubt Checker has answered, and is not told what it said.'),
    ('doubt-checker-claude', 'Doubt Checker (Claude)', 'answer-checker-claude', NULL,
     'Looks up on the web what the Quality Reader found untrue in a question, with the whole question before it, and says whether it is fine or wrong.')
  ) AS v (slug, name, pattern, effort, description) JOIN harness.agents a ON a.slug = v.pattern
ON CONFLICT (slug) DO UPDATE SET status = 'active';   -- paused by this migration's rollback
DO $$ BEGIN
  IF (SELECT count(*) FROM harness.agents WHERE slug IN ('doubt-checker-codex', 'doubt-checker-claude')) <> 2 THEN RAISE EXCEPTION 'The answer checkers are not here, so the doubt checkers have no accounts to start from'; END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('doubts.on', 'false'::jsonb, 'Doubt Checker: whether two AIs look up what the Quality Reader found untrue, and repair or take out what both call wrong.'),
  ('doubts.per_day', '20'::jsonb, 'Doubt Checker: how many doubts it takes up in 24 hours.')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.doubt_checks TO service_role;
    GRANT EXECUTE ON FUNCTION harness.doubt_check_done(uuid, uuid, uuid, jsonb) TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
