-- The questions of the public practice rounds, which stood in the website's public code. A round is judged in the browser and pays
-- nothing, so it goes out with its answers; no real game asks these any more. One row a game and language, ready to send. Filled
-- by scripts/practice-sets-seed.ts from a private file.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
CREATE TABLE IF NOT EXISTS public.practice_sets (
  game text NOT NULL,
  locale text NOT NULL,
  -- Of what was sent: the same content is the same version.
  version text NOT NULL,
  content jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game, locale),
  CONSTRAINT chk_practice_sets_game CHECK (game ~ '^[a-z-]{2,40}$'),
  CONSTRAINT chk_practice_sets_locale CHECK (locale ~ '^[a-z]{2}$'),
  CONSTRAINT chk_practice_sets_content CHECK (jsonb_typeof(content) = 'object')
);
ALTER TABLE public.practice_sets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.practice_sets FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.practice_sets TO service_role;
