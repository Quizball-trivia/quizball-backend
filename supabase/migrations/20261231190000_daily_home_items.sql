-- Fixed home places in the daily games that draw a set for each member (Money Drop, Career Path, Missing XI, Countdown):
-- so many questions of a day are about the player's own country. Which questions are, is written here; the text stays
-- where it is. No places until HQ sets them.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.daily_home_items (
  -- The daily's own key: 'moneyDrop', 'careerPath', 'missingXi', 'countdown'.
  challenge_type text NOT NULL,
  market text NOT NULL,
  question_id uuid NOT NULL REFERENCES public.questions(id) ON DELETE CASCADE,
  -- What makes it one of the country's, for the person who checks it.
  why text NOT NULL,
  -- Every check of harness.home_item_checks passed, for the text as it is now: only then a player gets it.
  ready_at timestamptz,
  out_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (challenge_type, market, question_id),
  CONSTRAINT chk_daily_home_items_type CHECK (challenge_type ~ '^[a-zA-Z]{1,40}$'),
  CONSTRAINT chk_daily_home_items_market CHECK (market ~ '^[a-z]{2,8}$'),
  CONSTRAINT chk_daily_home_items_why CHECK (length(btrim(why)) BETWEEN 1 AND 500)
);
CREATE INDEX IF NOT EXISTS idx_daily_home_items_question ON public.daily_home_items (question_id);

-- What a member got in a home place. Kept, unlike the 60 days of daily_challenge_served_questions: an item comes back
-- only after the country's others were given.
CREATE TABLE IF NOT EXISTS public.daily_home_served (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  challenge_type text NOT NULL,
  question_id uuid NOT NULL REFERENCES public.questions(id) ON DELETE CASCADE,
  day date NOT NULL,
  times integer NOT NULL DEFAULT 1,
  PRIMARY KEY (user_id, challenge_type, question_id)
);
CREATE INDEX IF NOT EXISTS idx_daily_home_served_question ON public.daily_home_served (question_id);

ALTER TABLE public.daily_home_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.daily_home_served ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.daily_home_items, public.daily_home_served FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.daily_home_items, public.daily_home_served TO service_role;

INSERT INTO harness.policies (key, value, note) VALUES
  ('local-content.places.money-drop', '0', 'Money Drop: how many of the 5 questions are about the player''s own country (0: as before). Works only while local-content.on and the country are on.'),
  ('local-content.places.career-path', '0', 'Career Path: how many of the 3 footballers are of the player''s own country (0: as before). Works only while local-content.on and the country are on.'),
  ('local-content.places.missing-xi', '0', 'Missing XI: how many of the 3 line-ups are of the player''s own country (0: as before). Works only while local-content.on and the country are on.'),
  ('local-content.places.countdown', '0', 'Countdown: how many of the 2 lists are about the player''s own country (0: as before). Works only while local-content.on and the country are on.')
ON CONFLICT (key) DO NOTHING;
