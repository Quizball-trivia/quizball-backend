-- An editor of HQ who is no admin gets up to three pages, each a right of its own: local questions, goals, doubtful answers.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE harness.local_desk_editors
  ADD COLUMN IF NOT EXISTS desk boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS goals boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS answers boolean NOT NULL DEFAULT false;

-- What an editor decided about goals and answers. (Local questions keep theirs in harness.local_desk_decisions.)
CREATE TABLE harness.editor_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  member text NOT NULL CHECK (length(member) <= 200),
  kind text NOT NULL CHECK (kind IN ('goal', 'doubt', 'refused')),
  item_id text NOT NULL,
  word text NOT NULL CHECK (word IN ('yes', 'no', 'unsure', 'again')),
  -- What it was about, for the line that offers to undo it.
  title text NOT NULL DEFAULT '' CHECK (length(title) <= 300),
  -- The row as it was, and what tells that nobody has touched it since. Null: it did not get that far.
  before jsonb,
  after text,
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  undone_at timestamptz
);
-- Two who decide at once: one of them is first. (A goal that was sent back can come again.)
CREATE UNIQUE INDEX editor_decisions_once ON harness.editor_decisions (kind, item_id) WHERE undone_at IS NULL AND kind <> 'goal';
CREATE INDEX idx_editor_decisions_last ON harness.editor_decisions (user_id, decided_at DESC);

ALTER TABLE harness.editor_decisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.editor_decisions FROM PUBLIC, anon, authenticated;
GRANT ALL ON harness.editor_decisions TO service_role;
