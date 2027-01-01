-- A one-attempt solo quiz about the ორშაბათობა podcast, with a leaderboard. The questions live in podcast_quizzes
-- (loaded by scripts/podcast-quiz-load.ts from private files); each player's single run is a podcast_quiz_runs row.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.podcast_quizzes (
  slug text PRIMARY KEY,
  title text NOT NULL,
  -- Players see the quiz only while it is open.
  is_open boolean NOT NULL DEFAULT false,
  -- Server-only: the questions with their answers and clips.
  questions jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_podcast_quizzes_questions CHECK (jsonb_typeof(questions) = 'array')
);

CREATE TABLE IF NOT EXISTS public.podcast_quiz_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL REFERENCES public.podcast_quizzes(slug) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  -- One entry per settled question, in order: {a: what was answered, ok, ms}.
  answers jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- When the open question was shown; null between questions.
  asked_at timestamptz,
  correct integer NOT NULL DEFAULT 0,
  time_ms integer NOT NULL DEFAULT 0,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_podcast_quiz_runs_user UNIQUE (slug, user_id),
  CONSTRAINT chk_podcast_quiz_runs_answers CHECK (jsonb_typeof(answers) = 'array'),
  CONSTRAINT chk_podcast_quiz_runs_result CHECK (correct >= 0 AND time_ms >= 0)
);

-- The board reads finished runs in its own order: most right, then fastest, then first to finish.
CREATE INDEX IF NOT EXISTS idx_podcast_quiz_runs_board
  ON public.podcast_quiz_runs (slug, correct DESC, time_ms, completed_at)
  WHERE completed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_podcast_quiz_runs_user ON public.podcast_quiz_runs (user_id);

-- Server-only (RLS without policies, no client grants): answers must never be readable through the Data API.
ALTER TABLE public.podcast_quizzes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.podcast_quiz_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.podcast_quizzes, public.podcast_quiz_runs FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.podcast_quizzes, public.podcast_quiz_runs TO service_role;

DROP TRIGGER IF EXISTS set_podcast_quizzes_updated_at ON public.podcast_quizzes;
CREATE TRIGGER set_podcast_quizzes_updated_at
  BEFORE UPDATE ON public.podcast_quizzes
  FOR EACH ROW EXECUTE FUNCTION public.trigger_set_updated_at();

DROP TRIGGER IF EXISTS set_podcast_quiz_runs_updated_at ON public.podcast_quiz_runs;
CREATE TRIGGER set_podcast_quiz_runs_updated_at
  BEFORE UPDATE ON public.podcast_quiz_runs
  FOR EACH ROW EXECUTE FUNCTION public.trigger_set_updated_at();
