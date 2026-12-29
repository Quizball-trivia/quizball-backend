-- Local Desk scoped access (local_editor right without altering public.users),
-- immutable decision audit/undo log (B3), nightly content orders (Step 3),
-- and custom idea drafts waiting for a connected AI seat (Step 4).
-- New tables in harness schema only: zero locks on live gameplay tables.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Accounts granted the scoped `local_editor` right: can open ONLY /hq/local and its
-- Local Desk endpoints. Never creates an hq.members row and never grants admin access.
CREATE TABLE IF NOT EXISTS harness.local_desk_editors (
  user_id uuid PRIMARY KEY,
  active boolean NOT NULL DEFAULT true,
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 300),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Every Good / Change / Not good decision recorded on Local Desk, with full pre-images
-- so Undo identifies the exact decision by immutable id and editor_id without destroying
-- prior checks or restoring unrelated countries.
CREATE TABLE IF NOT EXISTS harness.local_desk_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  editor_id uuid NOT NULL,
  editor_name text NOT NULL CHECK (length(btrim(editor_name)) BETWEEN 1 AND 200),
  game text NOT NULL CHECK (game IN ('moneyDrop', 'careerPath', 'missingXi', 'countdown')),
  market text NOT NULL CHECK (market ~ '^[a-z]{2,8}$'),
  question_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('good', 'change', 'not_good')),
  reason text,
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  prev_mark jsonb,
  prev_home_items jsonb NOT NULL DEFAULT '[]'::jsonb,
  prev_check jsonb,
  report_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  undone_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_local_desk_decisions_editor ON harness.local_desk_decisions (editor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_local_desk_decisions_item ON harness.local_desk_decisions (game, market, question_id);

-- Step 3: Local Desk orders ("Make these") with nightly caps (max 5 per game+country, max 20 total/night).
CREATE TABLE IF NOT EXISTS harness.local_desk_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 160),
  game text NOT NULL CHECK (game IN ('moneyDrop', 'careerPath', 'countdown')),
  market text NOT NULL CHECK (market ~ '^[a-z]{2,8}$'),
  wanted integer NOT NULL CHECK (wanted BETWEEN 1 AND 5),
  difficulty text NOT NULL DEFAULT 'mixed' CHECK (difficulty IN ('easy', 'medium', 'hard', 'mixed')),
  topic text NOT NULL DEFAULT '' CHECK (length(topic) <= 500),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done', 'cancelled')),
  night_day date NOT NULL,
  brief_id uuid,
  editor_id uuid NOT NULL,
  editor_name text NOT NULL CHECK (length(btrim(editor_name)) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_local_desk_orders_night ON harness.local_desk_orders (night_day, state);
CREATE INDEX IF NOT EXISTS idx_local_desk_orders_market ON harness.local_desk_orders (market, created_at DESC);

-- Step 4: "My own idea" drafts & plans. Without a connected AI seat, no AI call runs.
CREATE TABLE IF NOT EXISTS harness.local_desk_ideas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  editor_id uuid NOT NULL,
  editor_name text NOT NULL CHECK (length(btrim(editor_name)) BETWEEN 1 AND 200),
  prompt text NOT NULL CHECK (length(btrim(prompt)) BETWEEN 3 AND 500),
  status text NOT NULL CHECK (status IN ('no_seat', 'planned', 'ordered', 'cancelled')),
  plan jsonb,
  order_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_local_desk_ideas_editor ON harness.local_desk_ideas (editor_id, created_at DESC);

ALTER TABLE harness.local_desk_editors ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.local_desk_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.local_desk_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.local_desk_ideas ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON harness.local_desk_editors, harness.local_desk_decisions, harness.local_desk_orders, harness.local_desk_ideas FROM PUBLIC, anon, authenticated;
GRANT ALL ON harness.local_desk_editors, harness.local_desk_decisions, harness.local_desk_orders, harness.local_desk_ideas TO service_role;
