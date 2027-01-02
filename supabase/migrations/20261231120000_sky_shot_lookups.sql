-- Longshot answers that are looked up on the web while the player plays on. One row per (question, answer as compared),
-- whoever typed it; `runs` are the runs waiting for the verdict. The row goes once every one of them has it.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.sky_shot_lookups (
  question_id text NOT NULL REFERENCES public.sky_shot_questions(id) ON DELETE CASCADE,
  key text NOT NULL,
  typed text NOT NULL,
  -- The day whose content the answer was typed on.
  day date NOT NULL,
  -- A run for the day's ranking waits for it: those are looked up first.
  ranked boolean NOT NULL DEFAULT false,
  runs uuid[] NOT NULL,
  tries integer NOT NULL DEFAULT 0,
  due_at timestamptz NOT NULL DEFAULT now(),
  -- A server is at it until then; one that stopped in the middle leaves the row to the others.
  busy_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (question_id, key),
  CONSTRAINT chk_sky_shot_lookups_tries CHECK (tries >= 0)
);
CREATE INDEX IF NOT EXISTS idx_sky_shot_lookups_due ON public.sky_shot_lookups (due_at);

-- Server-only (RLS without policies, no client grants).
ALTER TABLE public.sky_shot_lookups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sky_shot_lookups FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.sky_shot_lookups TO service_role;
