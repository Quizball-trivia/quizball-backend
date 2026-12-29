-- What was checked of each home item (daily_home_items), one row a point. A point without a row was not done, and a row
-- counts only for the text it was made on: `seen` is a hash of the part of the question that point is about.
--   a a page says it · b another maker answered it alone · c about home, and stays true · d not a second time in the bank
--   e the level fits · f all twelve languages, right letters · g every right answer is accepted when typed
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS harness.home_item_checks (
  challenge_type text NOT NULL,
  question_id uuid NOT NULL REFERENCES public.questions(id) ON DELETE CASCADE,
  point text NOT NULL,
  -- Point c alone is about one country; the others are the same for all: ''.
  market text NOT NULL DEFAULT '',
  passed boolean NOT NULL,
  -- Who or what checked it: an agent's model, a script, a person.
  checked_by text NOT NULL,
  -- Point e without real answers: how hard a reader thinks it is.
  guess boolean NOT NULL DEFAULT false,
  note text,
  url text,
  seen text NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (question_id, challenge_type, point, market),
  CONSTRAINT chk_home_item_checks_point CHECK (point IN ('a', 'b', 'c', 'd', 'e', 'f', 'g')),
  CONSTRAINT chk_home_item_checks_market CHECK ((point = 'c') = (market <> '') AND market ~ '^([a-z]{2,8})?$'),
  CONSTRAINT chk_home_item_checks_guess CHECK (NOT guess OR point = 'e'),
  CONSTRAINT chk_home_item_checks_by CHECK (length(btrim(checked_by)) BETWEEN 1 AND 80),
  CONSTRAINT chk_home_item_checks_seen CHECK (seen ~ '^[0-9a-f]{32}$'),
  CONSTRAINT chk_home_item_checks_note CHECK (length(note) <= 600),
  CONSTRAINT chk_home_item_checks_url CHECK (url ~ '^https?://' AND length(url) <= 600)
);
ALTER TABLE harness.home_item_checks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.home_item_checks FROM PUBLIC, anon, authenticated;
GRANT ALL ON harness.home_item_checks TO service_role;

INSERT INTO harness.policies (key, value, note) VALUES
  ('local-content.floor', '30', 'Local content: for how many days without a repeat each game and country should have checked items. Below it the table is yellow.'),
  ('local-content.alarm', '10', 'Local content: below so many days the table is red.'),
  ('local-content.countries', '["uk", "es", "it", "fr", "de", "br", "tr", "ge"]', 'Local content: the countries every game with local content is filled for.')
ON CONFLICT (key) DO NOTHING;
