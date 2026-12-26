-- "Something is wrong here": one place for a report from any game. Until now five games had an "I was right" button of
-- their own and nobody read what it wrote. New tables only; nothing that exists is changed.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.game_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The game as HQ names it (harness.games.ts).
  game text NOT NULL,
  place text NOT NULL,
  -- The day, or the match, run or attempt the reporter played.
  context text NOT NULL,
  round smallint,
  -- The item in HQ (shelf + id), found by the server: what the browser gets carries no id that could be looked up.
  shelf text,
  item_id text,
  -- What HQ lists it under: the item, or without one the day or match and its round (a comment left with stars: itself).
  about text NOT NULL GENERATED ALWAYS AS (coalesce(item_id, CASE WHEN context = 'rating' THEN 'report:' || id::text ELSE place || ':' || context || coalesce(':' || round::text, '') END)) STORED,
  content_version text,
  kind text NOT NULL,
  typed text,
  comment text,
  -- What it was about where the game can say more than the item: the two clubs of a pair, the two clues of a square.
  subject text,
  -- The language the game was played in; an older report did not say.
  locale text,
  platform text,
  user_id uuid REFERENCES public.users(id) ON DELETE CASCADE,
  guest_id uuid REFERENCES public.guest_sessions(id) ON DELETE CASCADE,
  -- Set for a report copied from an older table, so that it is copied once.
  source_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- When it came into this table: 90 days later the player and the words are taken out, and the rest stays.
  stored_at timestamptz NOT NULL DEFAULT now(),
  -- When the nightly reader took it in (or, for "my answer was right", the answer check fetched it).
  read_at timestamptz,
  CONSTRAINT chk_game_reports_game CHECK (game ~ '^[a-z0-9-]{2,40}$'),
  CONSTRAINT chk_game_reports_place CHECK (place IN ('daily', 'room', 'duel', 'match', 'solo')),
  CONSTRAINT chk_game_reports_context CHECK (char_length(context) BETWEEN 1 AND 64),
  CONSTRAINT chk_game_reports_round CHECK (round IS NULL OR round BETWEEN 0 AND 199),
  CONSTRAINT chk_game_reports_item CHECK ((shelf IS NULL) = (item_id IS NULL) AND char_length(item_id) <= 200 AND char_length(shelf) <= 40),
  CONSTRAINT chk_game_reports_kind CHECK (kind IN ('answer_right', 'question_wrong', 'translation_wrong', 'picture_or_name_wrong', 'other')),
  CONSTRAINT chk_game_reports_typed CHECK (char_length(typed) BETWEEN 1 AND 60),
  CONSTRAINT chk_game_reports_comment CHECK (char_length(comment) BETWEEN 1 AND 300),
  CONSTRAINT chk_game_reports_subject CHECK (char_length(subject) <= 200),
  CONSTRAINT chk_game_reports_locale CHECK (locale IS NOT NULL OR source_ref IS NOT NULL),
  CONSTRAINT chk_game_reports_owner CHECK (user_id IS NULL OR guest_id IS NULL)
);

-- The same player says the same thing about the same round once.
CREATE UNIQUE INDEX IF NOT EXISTS uq_game_reports_user ON public.game_reports (user_id, game, context, coalesce(round, -1), coalesce(item_id, ''), kind, lower(coalesce(typed, ''))) WHERE user_id IS NOT NULL AND source_ref IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_game_reports_guest ON public.game_reports (guest_id, game, context, coalesce(round, -1), coalesce(item_id, ''), kind, lower(coalesce(typed, ''))) WHERE guest_id IS NOT NULL AND source_ref IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_game_reports_source ON public.game_reports (source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_game_reports_unread ON public.game_reports (created_at) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_game_reports_forget ON public.game_reports (stored_at) WHERE user_id IS NOT NULL OR guest_id IS NOT NULL OR typed IS NOT NULL OR comment IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_game_reports_created ON public.game_reports (created_at);
CREATE INDEX IF NOT EXISTS idx_game_reports_about ON public.game_reports (game, about);
-- For the accounts and guests that are deleted: the unique ones above leave out what was copied from older tables.
CREATE INDEX IF NOT EXISTS idx_game_reports_user_id ON public.game_reports (user_id);
CREATE INDEX IF NOT EXISTS idx_game_reports_guest_id ON public.game_reports (guest_id);

ALTER TABLE public.game_reports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.game_reports FROM PUBLIC, anon, authenticated;

-- What became of each reported item. One row per item, whatever was said of it and by how many. Shelf 'none': a report
-- that names no item (game_reports.about).
CREATE TABLE IF NOT EXISTS harness.report_items (
  game text NOT NULL CHECK (char_length(game) BETWEEN 1 AND 40),
  shelf text NOT NULL CHECK (char_length(shelf) BETWEEN 1 AND 40),
  item_id text NOT NULL CHECK (char_length(item_id) BETWEEN 1 AND 200),
  kinds text[] NOT NULL DEFAULT '{}',
  players integer NOT NULL DEFAULT 0,
  first_at timestamptz NOT NULL,
  last_at timestamptz NOT NULL,
  -- waiting: not asked about yet · asked: with the two checkers · out: both called it wrong, it is taken out or marked bad
  -- fine: both called it right · person: the checkers do not agree, or no checker can judge it · gone: no longer in the game
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'asked', 'out', 'fine', 'person', 'gone')),
  title text NOT NULL DEFAULT '' CHECK (char_length(title) <= 600),
  said text NOT NULL DEFAULT '' CHECK (char_length(said) <= 600),
  tries smallint NOT NULL DEFAULT 0,
  round_id uuid REFERENCES harness.content_rounds(id) ON DELETE SET NULL,
  asked_at timestamptz,
  decided_at timestamptz,
  -- The person who said so. The nightly reader never changes that; new reports open it again after a month.
  decided_by text CHECK (char_length(decided_by) <= 200),
  PRIMARY KEY (game, shelf, item_id)
);
CREATE INDEX IF NOT EXISTS harness_report_items_state ON harness.report_items (state, players DESC, last_at DESC);

ALTER TABLE harness.report_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.report_items FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.report_items TO service_role;
  END IF;
END $$;

-- The nightly reader starts switched off: a person turns it on in HQ, on the page of the content makers.
INSERT INTO harness.makers (id, on_switch, says) VALUES ('report-reader', false, 'Never ran yet') ON CONFLICT (id) DO NOTHING;

NOTIFY pgrst, 'reload schema';
