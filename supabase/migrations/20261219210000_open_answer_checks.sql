-- Live checks of typed answers. A verdict now says when nobody could settle it, whether it came from a web search and
-- which page settled it; open_answer_checks counts the checks of a day, per game, against a daily allowance.
-- sky_shot_judgements is tiny (the game is unreleased) and the new columns have constant defaults: no table rewrite.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.sky_shot_judgements
  -- Neither memory nor a search settled it: the player was not given the answer, and a person should look.
  ADD COLUMN IF NOT EXISTS unsure boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS searched boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS source_url text;

CREATE TABLE IF NOT EXISTS public.open_answer_checks (
  day date NOT NULL,
  game text NOT NULL,
  step text NOT NULL,
  used integer NOT NULL DEFAULT 0,
  PRIMARY KEY (day, game, step),
  CONSTRAINT chk_open_answer_checks_step CHECK (step IN ('recall', 'search')),
  CONSTRAINT chk_open_answer_checks_used CHECK (used >= 0)
);

-- Server-only (RLS without policies, no client grants).
ALTER TABLE public.open_answer_checks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.open_answer_checks FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.open_answer_checks TO service_role;
