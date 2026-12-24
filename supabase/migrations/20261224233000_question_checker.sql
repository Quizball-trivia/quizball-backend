-- The Question Checker: every night two agents of different model families answer a few hundred bank questions without
-- seeing our answer (game 'bank' in harness.content_rounds; what each found is kept in content_checks like Kick Off's).
-- New tables only (their link to public.questions holds up writes to it for a moment).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Where each bank question stands with the checker. No row: never asked.
CREATE TABLE harness.question_watch (
  question_id uuid PRIMARY KEY REFERENCES public.questions(id) ON DELETE CASCADE,
  -- When a round last asked it, and questions.updated_at as it was then (newer: it may read differently now).
  asked_at    timestamptz NOT NULL,
  seen_at     timestamptz NOT NULL,
  -- How many rounds in a row only one checker objected: asked again first thing twice, then left for a person to look at.
  doubts      smallint NOT NULL DEFAULT 0,
  -- Taken off by the checker, why, and what went off with it (Kick Off copies, partner games): HQ puts back exactly that.
  off_at      timestamptz,
  off_reason  text,
  off_with    jsonb
);
CREATE INDEX harness_question_watch_off ON harness.question_watch (off_at DESC) WHERE off_at IS NOT NULL;

-- Questions known to be wrong, mixed into every round to see whether the checkers still notice. The content is loaded
-- from the private store, never from this repository.
CREATE TABLE harness.question_check_tests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category      text NOT NULL CHECK (btrim(category) <> ''),
  -- {"prompt": {en, ka, …}, "options": [{en, ka, …}, …], "correctIndex": n}: the wrong version, in every language.
  payload       jsonb NOT NULL CHECK (jsonb_typeof(payload->'options') = 'array' AND jsonb_typeof(payload->'prompt') = 'object'),
  fault         text NOT NULL,
  last_used_at  timestamptz
);

ALTER TABLE harness.question_watch ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.question_check_tests ENABLE ROW LEVEL SECURITY;

INSERT INTO harness.policies (key, value, note) VALUES
  ('content_check.bank.on', 'false'::jsonb, 'Question Checker: whether the question bank is checked again every night.'),
  ('content_check.bank.per_day', '360'::jsonb, 'Question Checker: how many bank questions two agents look at each night.')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON harness.question_watch, harness.question_check_tests TO service_role';
  END IF;
END $$;
