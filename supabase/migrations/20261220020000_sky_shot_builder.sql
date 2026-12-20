-- The Sky Shot builder (a worker on the HQ server): what HQ asked it to make, and what it is doing now.
-- New tables only.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.sky_shot_build_requests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  questions smallint NOT NULL,
  asked_by uuid,
  asked_at timestamptz NOT NULL DEFAULT now(),
  state text NOT NULL DEFAULT 'waiting',
  started_at timestamptz,
  finished_at timestamptz,
  made smallint NOT NULL DEFAULT 0,
  note text NOT NULL DEFAULT '',
  CONSTRAINT chk_sky_shot_build_requests_questions CHECK (questions BETWEEN 1 AND 49),
  CONSTRAINT chk_sky_shot_build_requests_state CHECK (state IN ('waiting', 'working', 'done', 'failed'))
);
-- At most one request waits or runs at a time: pressing the button twice does not queue twice.
CREATE UNIQUE INDEX IF NOT EXISTS uq_sky_shot_build_requests_open ON public.sky_shot_build_requests ((true)) WHERE state IN ('waiting', 'working');
CREATE INDEX IF NOT EXISTS idx_sky_shot_build_requests_asked ON public.sky_shot_build_requests (asked_at DESC);

CREATE TABLE IF NOT EXISTS public.sky_shot_builder_status (
  id smallint PRIMARY KEY DEFAULT 1,
  seen_at timestamptz NOT NULL DEFAULT now(),
  doing text NOT NULL DEFAULT '',
  -- Counts the worker reports: questions being built, in review, approved and waiting to be loaded.
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT chk_sky_shot_builder_status_one CHECK (id = 1)
);

-- Server-only (RLS without policies, no client grants).
ALTER TABLE public.sky_shot_build_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sky_shot_build_requests FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.sky_shot_build_requests TO service_role;
ALTER TABLE public.sky_shot_builder_status ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sky_shot_builder_status FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.sky_shot_builder_status TO service_role;
