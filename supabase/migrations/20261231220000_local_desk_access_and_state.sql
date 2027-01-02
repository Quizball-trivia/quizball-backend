-- Local Desk scoped access (checked ONLY by the local-desk router, fresh PK lookup, no cache),
-- pre-built cards and per-country summaries (<= 10 ms desk reads), isolated wrong-fact log
-- (live moderation gated by local_desk.report_live = false), optimistic-concurrency undo log,
-- nightly content orders, and custom idea drafts.
-- New tables in harness schema only: zero locks on live gameplay tables.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Accounts granted access to /hq/local and /api/v1/admin/harness/local-desk* ONLY.
-- Read fresh by primary key on every local-desk request (no cache); never touches shared sign-in or hq.members.
CREATE TABLE IF NOT EXISTS harness.local_desk_editors (
  user_id uuid PRIMARY KEY,
  active boolean NOT NULL DEFAULT true,
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 300),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Pre-built review cards written by scripts/local-desk-load.ts so GET /local-desk computes nothing at request time.
CREATE TABLE IF NOT EXISTS harness.local_desk_cards (
  challenge_type text NOT NULL CHECK (challenge_type IN ('moneyDrop', 'careerPath', 'missingXi', 'countdown')),
  market text NOT NULL CHECK (market ~ '^[a-z]{2,8}$'),
  question_id uuid NOT NULL,
  difficulty text NOT NULL CHECK (difficulty IN ('easy', 'medium', 'hard')),
  sort_order integer NOT NULL DEFAULT 0,
  all_passed boolean NOT NULL DEFAULT false,
  has_failed boolean NOT NULL DEFAULT false,
  blocked_reason text,
  blocked_reason_ka text,
  preview_en jsonb NOT NULL,
  preview_ka jsonb NOT NULL,
  proof jsonb NOT NULL,
  checks jsonb NOT NULL DEFAULT '[]'::jsonb,
  live_for_all boolean NOT NULL DEFAULT false,
  out_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (market, challenge_type, question_id)
);
CREATE INDEX IF NOT EXISTS idx_local_desk_cards_queue
  ON harness.local_desk_cards (market, sort_order, question_id)
  WHERE out_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_local_desk_cards_question
  ON harness.local_desk_cards (challenge_type, question_id);

-- Pre-built per-country, per-game inventory summary rows written by scripts/local-desk-load.ts
-- and updated in O(1) per review. Shortages are NEVER stored: computed on read from inventory counters.
CREATE TABLE IF NOT EXISTS harness.local_desk_summaries (
  market text NOT NULL CHECK (market ~ '^[a-z]{2,8}$'),
  game text NOT NULL CHECK (game IN ('moneyDrop', 'careerPath', 'missingXi', 'countdown', 'ticTacToe')),
  places integer NOT NULL DEFAULT 1 CHECK (places >= 1),
  items_total integer NOT NULL DEFAULT 0 CHECK (items_total >= 0),
  items_ready integer NOT NULL DEFAULT 0 CHECK (items_ready >= 0),
  items_open integer NOT NULL DEFAULT 0 CHECK (items_open >= 0),
  items_failed integer NOT NULL DEFAULT 0 CHECK (items_failed >= 0),
  items_soft integer NOT NULL DEFAULT 0 CHECK (items_soft >= 0),
  items_hard integer NOT NULL DEFAULT 0 CHECK (items_hard >= 0),
  days_consecutive integer NOT NULL DEFAULT 0 CHECK (days_consecutive >= 0),
  days_stored integer NOT NULL DEFAULT 0 CHECK (days_stored >= 0),
  owner_live boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (market, game)
);

-- Every Good / Change / Not good decision recorded on Local Desk, with pre-images AND exact applied timestamps
-- so Undo works ONLY if every affected row is still as this decision left it.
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
  applied_mark_at timestamptz,
  applied_check_at timestamptz,
  applied_out_at timestamptz,
  report_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  undone_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_local_desk_decisions_editor ON harness.local_desk_decisions (editor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_local_desk_decisions_item ON harness.local_desk_decisions (game, market, question_id);

-- Desk's own wrong-fact flag table. Never touches public.game_reports unless local_desk.report_live = true.
CREATE TABLE IF NOT EXISTS harness.local_desk_fact_flags (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  decision_id uuid NOT NULL UNIQUE,
  game text NOT NULL CHECK (game IN ('moneyDrop', 'careerPath', 'missingXi', 'countdown')),
  market text NOT NULL CHECK (market ~ '^[a-z]{2,8}$'),
  question_id uuid NOT NULL,
  editor_id uuid NOT NULL,
  editor_name text NOT NULL CHECK (length(btrim(editor_name)) BETWEEN 1 AND 200),
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  live_for_all boolean NOT NULL DEFAULT false,
  sent_to_live_report_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  undone_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_local_desk_fact_flags_open ON harness.local_desk_fact_flags (created_at DESC) WHERE undone_at IS NULL;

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
ALTER TABLE harness.local_desk_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.local_desk_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.local_desk_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.local_desk_fact_flags ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.local_desk_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.local_desk_ideas ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON
  harness.local_desk_editors,
  harness.local_desk_cards,
  harness.local_desk_summaries,
  harness.local_desk_decisions,
  harness.local_desk_fact_flags,
  harness.local_desk_orders,
  harness.local_desk_ideas
FROM PUBLIC, anon, authenticated;

GRANT ALL ON
  harness.local_desk_editors,
  harness.local_desk_cards,
  harness.local_desk_summaries,
  harness.local_desk_decisions,
  harness.local_desk_fact_flags,
  harness.local_desk_orders,
  harness.local_desk_ideas
TO service_role;
