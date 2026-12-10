-- Sky Shot, a solo daily on the daily-game kit: seven "name a footballer who…" prompts a day; the rarer the answer, the
-- higher the ball flies (score = the points of the seven kicks). Day content is private and names the footballer
-- release it was built for; every run, a member's or a guest session's, is a row in sky_shot_runs. New, empty tables:
-- the plain index builds block nothing.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.sky_shot_days (
  day date PRIMARY KEY,
  number integer NOT NULL,
  -- A hash of the stored content (up to 2^32), wider than int4: any content change is a new version.
  content_version bigint NOT NULL,
  -- Server-only: {release, prompts: [{id, family, label, accepted: [footballer id…], tiers}] x7}.
  prompts jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_sky_shot_days_number CHECK (number > 0),
  CONSTRAINT chk_sky_shot_days_content_version CHECK (content_version > 0),
  CONSTRAINT chk_sky_shot_days_prompts CHECK (jsonb_typeof(prompts) = 'object')
);

-- A run belongs to a member (user_id) or to a guest session (guest_id), never both; guest runs go with their
-- session when the guest sweeper retires it.
CREATE TABLE IF NOT EXISTS public.sky_shot_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES public.users(id) ON DELETE CASCADE,
  guest_id uuid REFERENCES public.guest_sessions(id) ON DELETE CASCADE,
  day date NOT NULL,
  ranked boolean NOT NULL DEFAULT false,
  content_version bigint NOT NULL,
  state jsonb NOT NULL,
  state_version integer NOT NULL DEFAULT 0,
  done boolean NOT NULL DEFAULT false,
  -- The points of the seven kicks (at most 100 each).
  score integer,
  -- Tenths of a second left on the clock over the kicks that scored (the board's tie-break: faster ranks higher).
  speed integer,
  completed_at timestamptz,
  -- Buenos Aires midnight ending `day`: ranked writes are fenced against the database clock at this instant.
  closes_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_sky_shot_runs_user_day UNIQUE (user_id, day),
  CONSTRAINT chk_sky_shot_runs_owner CHECK ((user_id IS NULL) <> (guest_id IS NULL)),
  CONSTRAINT chk_sky_shot_runs_ranked_member CHECK (NOT ranked OR user_id IS NOT NULL),
  CONSTRAINT chk_sky_shot_runs_content_version CHECK (content_version > 0),
  CONSTRAINT chk_sky_shot_runs_state_version CHECK (state_version >= 0),
  CONSTRAINT chk_sky_shot_runs_score CHECK (score BETWEEN 0 AND 700),
  CONSTRAINT chk_sky_shot_runs_speed CHECK (speed BETWEEN 0 AND 1750),
  CONSTRAINT chk_sky_shot_runs_done CHECK (done = (completed_at IS NOT NULL)),
  CONSTRAINT chk_sky_shot_runs_done_result CHECK (NOT done OR (score IS NOT NULL AND speed IS NOT NULL)),
  CONSTRAINT chk_sky_shot_runs_closes_at CHECK (closes_at > day::timestamp AT TIME ZONE 'UTC')
);

-- One run per player per day: the unique constraint binds members (NULL user_ids are distinct); guest runs get the
-- same rule. The index also serves the guest_sessions ON DELETE CASCADE lookup.
CREATE UNIQUE INDEX IF NOT EXISTS uq_sky_shot_runs_guest_day ON public.sky_shot_runs (guest_id, day) WHERE guest_id IS NOT NULL;
-- The board reads ranked, finished runs only, best first (score, then speed, then who finished first).
CREATE INDEX IF NOT EXISTS idx_sky_shot_runs_leaderboard ON public.sky_shot_runs (day, score DESC NULLS LAST, speed DESC NULLS LAST, completed_at) WHERE ranked AND done;
-- The settle sweep: only runs whose clock is open, by its deadline (ms).
CREATE INDEX IF NOT EXISTS idx_sky_shot_runs_open_clock ON public.sky_shot_runs (((state->>'dl')::float8)) WHERE NOT done AND state->>'open' = 'true';
-- A member's streak: their finished days, newest first.
CREATE INDEX IF NOT EXISTS idx_sky_shot_runs_user_done ON public.sky_shot_runs (user_id, day DESC) WHERE done AND user_id IS NOT NULL;

-- Server-only (RLS without policies, no client grants): prompts and accepted footballers must never be readable
-- through the Data API.
ALTER TABLE public.sky_shot_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sky_shot_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sky_shot_days, public.sky_shot_runs FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.sky_shot_days, public.sky_shot_runs TO service_role;

DROP TRIGGER IF EXISTS set_sky_shot_days_updated_at ON public.sky_shot_days;
CREATE TRIGGER set_sky_shot_days_updated_at
  BEFORE UPDATE ON public.sky_shot_days
  FOR EACH ROW EXECUTE FUNCTION public.trigger_set_updated_at();

DROP TRIGGER IF EXISTS set_sky_shot_runs_updated_at ON public.sky_shot_runs;
CREATE TRIGGER set_sky_shot_runs_updated_at
  BEFORE UPDATE ON public.sky_shot_runs
  FOR EACH ROW EXECUTE FUNCTION public.trigger_set_updated_at();
