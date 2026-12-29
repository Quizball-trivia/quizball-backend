-- Card Detective days, kept by HQ like those of the other daily games (harness.days.cards.ts). The game goes on reading
-- daily_card_detective_sets: HQ writes both in one transaction, and copies the days the game dealt itself.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.card_detective_days (
  day date PRIMARY KEY,
  number integer NOT NULL,
  content_version bigint NOT NULL,
  -- {cards: [{id, name, edition, position, overall, nation, league, club, stats, level, languages}]}: what people in HQ read.
  cards jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_card_detective_days_number CHECK (number > 0),
  CONSTRAINT chk_card_detective_days_content_version CHECK (content_version > 0),
  CONSTRAINT chk_card_detective_days_cards CHECK (jsonb_typeof(cards) = 'object')
);
CREATE TRIGGER trg_card_detective_days_updated_at BEFORE UPDATE ON public.card_detective_days
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();
ALTER TABLE public.card_detective_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.card_detective_days FROM anon, authenticated;

-- What a card says besides the name, in every language: {"en": …, "es": …}. The words are loaded from outside the repository.
CREATE TABLE public.fifa_card_words (
  kind text NOT NULL CHECK (kind IN ('nation', 'league', 'club')),
  -- As it stands on the card.
  word text NOT NULL CHECK (word <> ''),
  labels jsonb NOT NULL CHECK (jsonb_typeof(labels) = 'object' AND labels ? 'en'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, word)
);
ALTER TABLE public.fifa_card_words ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.fifa_card_words FROM anon, authenticated;

-- Off until a person switches it on.
INSERT INTO harness.policies (key, value, note) VALUES
  ('days.card-detective.store', 'false', 'Whether HQ stores Card Detective days and cards are shown in every language; off, the game deals each day itself and shows cards as before'),
  ('days.card-detective.ahead', '30', 'How many days of Card Detective HQ keeps ready'),
  ('days.card-detective.judge', 'true', 'Whether the Day Judge reads each Card Detective day before it is stored')
ON CONFLICT (key) DO NOTHING;
