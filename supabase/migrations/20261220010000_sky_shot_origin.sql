-- Sky Shot in HQ: where each answer came from and who checked it (origin), and a log of what changed (sky_shot_changes).
-- Both tables are tiny (the game is unreleased) and the new columns have constant defaults: no table rewrite.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.sky_shot_questions
  ADD COLUMN IF NOT EXISTS origin jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.sky_shot_judgements
  -- The learner's second look at a verdict: when it last looked and how often.
  ADD COLUMN IF NOT EXISTS learned_at timestamptz,
  ADD COLUMN IF NOT EXISTS learn_tries smallint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS public.sky_shot_changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  question_id text NOT NULL REFERENCES public.sky_shot_questions(id) ON DELETE CASCADE,
  actor text NOT NULL,
  kind text NOT NULL,
  detail text NOT NULL DEFAULT '',
  source_url text,
  -- Who in HQ did it, and the whole question as it was before (a person's edit or a rebuild): enough to undo it.
  user_id uuid,
  before jsonb,
  CONSTRAINT chk_sky_shot_changes_actor CHECK (actor IN ('pipeline', 'learner', 'hq')),
  CONSTRAINT chk_sky_shot_changes_kind CHECK (kind IN ('question', 'edit', 'answer', 'spelling', 'settled', 'disputed'))
);
CREATE INDEX IF NOT EXISTS idx_sky_shot_changes_at ON public.sky_shot_changes (at DESC);
CREATE INDEX IF NOT EXISTS idx_sky_shot_changes_question ON public.sky_shot_changes (question_id, at DESC);

-- Server-only (RLS without policies, no client grants).
ALTER TABLE public.sky_shot_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sky_shot_changes FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.sky_shot_changes TO service_role;
