-- Kick Off plays copies of the bank's questions. A round of the server (harness.kick-off-copies.ts) compares each copy with
-- its question and writes here what it found. No trigger, and nothing that a game reads: without this table only that round stops.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.kick_off_copies (
  item_id      text PRIMARY KEY,
  -- its question, also once that is deleted; null: the bank has none with this copy
  question_id  uuid,
  -- made from a bank question (content-checks.ts, isBankCopy): then one without a question lost it
  of_bank      boolean NOT NULL,
  -- gone, off: its question was deleted, or is not played · answer: what is right in one is wrong in the other · wording: the right answer reads differently · texts: it reads differently in `languages`
  -- unclear: the two cannot be compared · null: as its question
  found        text CHECK (found IN ('gone', 'off', 'answer', 'wording', 'texts', 'unclear')),
  says         text,
  languages    text[] NOT NULL DEFAULT '{}',
  -- a person called this copy good as it reads: it stays, whatever was found
  kept         boolean NOT NULL DEFAULT false,
  -- it has a Good mark, and nobody knows whether that was about this very version: it does not go out, the daily check reads it
  ask          boolean NOT NULL DEFAULT false,
  -- of the copy as it was compared (content-checks.ts, contentHash)
  content_hash text,
  found_at     timestamptz,
  seen_at      timestamptz,
  -- the round switched it off
  off_at       timestamptz,
  -- the version a person kept (contentHash), and who did: another version is judged anew
  kept_hash    text,
  kept_by      text,
  kept_at      timestamptz
);
CREATE INDEX harness_kick_off_copies_question ON harness.kick_off_copies (question_id) WHERE question_id IS NOT NULL;
CREATE INDEX harness_kick_off_copies_found ON harness.kick_off_copies (found, found_at) WHERE found IS NOT NULL;
ALTER TABLE harness.kick_off_copies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.kick_off_copies FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.kick_off_copies TO service_role;
  END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('copies.mode', '"off"'::jsonb, 'Kick Off copies held against the question bank: off, dry (only looks and counts) or on (switches a copy off when its question is out of the games or has another right answer). When too many go off at once it turns itself off.'),
  ('copies.most', '25'::jsonb, 'Kick Off copies: at most this many are switched off by the round in 24 hours. With one more it stops and a person has to look. Switching the round off and on changes nothing about it.'),
  ('copies.count_from', '""'::jsonb, 'Kick Off copies: from this moment (a time like 2027-01-01T10:00:00Z) copies.most counts anew. Only a person sets it, after looking at the list. Empty: always the last 24 hours.'),
  ('copies.checks_per_day', '20'::jsonb, 'Kick Off copies that only read differently from their question: this many a day are given to the daily check first.')
ON CONFLICT (key) DO NOTHING;
