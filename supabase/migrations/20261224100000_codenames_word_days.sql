-- The daily Codenames moves from picture boards to word boards. A day holds one board per language (25 words with
-- their key, two meanings each, and the bot's four clues). The runs stay in codenames_runs: one run per player per day,
-- whichever board the day had. Private like every days table: the key reaches a player only through the server's views.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.codenames_word_days (
  day date PRIMARY KEY,
  number integer NOT NULL,
  content_version bigint NOT NULL,
  -- {<language>: {cards: [25], clues: [4]}}
  boards jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_codenames_word_days_number CHECK (number > 0),
  CONSTRAINT chk_codenames_word_days_content_version CHECK (content_version > 0),
  CONSTRAINT chk_codenames_word_days_boards CHECK (jsonb_typeof(boards) = 'object')
);

ALTER TABLE public.codenames_word_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.codenames_word_days FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.codenames_word_days TO service_role;

DROP TRIGGER IF EXISTS set_codenames_word_days_updated_at ON public.codenames_word_days;
CREATE TRIGGER set_codenames_word_days_updated_at
  BEFORE UPDATE ON public.codenames_word_days
  FOR EACH ROW EXECUTE FUNCTION public.trigger_set_updated_at();

INSERT INTO harness.policies (key, value, note) VALUES
  ('days.codenames.ahead', '30'::jsonb, 'Codenames: how many days after today should already be stored. HQ deals the missing word boards itself, one per language.'),
  ('days.codenames.store', 'true'::jsonb, 'Codenames: whether HQ stores the days it deals. Off = no new days are added.')
ON CONFLICT (key) DO NOTHING;
