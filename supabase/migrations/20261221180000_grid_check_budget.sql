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
