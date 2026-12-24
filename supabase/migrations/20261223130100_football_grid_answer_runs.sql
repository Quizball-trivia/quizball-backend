-- Every run of a Tic Tac Toe answers update (the nightly one and a big sweep), one row each, for HQ: which answers
-- it started from, which new set it built, whether the two were compared on the right names players typed, and
-- whether the new set went into use. football_grid_answer_nights keeps one row a night; a sweep and a nightly run
-- the same day each keep their own row here. Counts only, never a name or an answer.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.football_grid_answer_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  night date NOT NULL,
  ran_at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL CHECK (kind IN ('nightly', 'sweep')),
  status text NOT NULL CHECK (status IN ('updated', 'nothing_new', 'stopped', 'failed')),
  base_label text CHECK (base_label IS NULL OR length(base_label) <= 64),
  candidate_label text CHECK (candidate_label IS NULL OR length(candidate_label) <= 64),
  compared boolean NOT NULL DEFAULT false,
  right_typed integer CHECK (right_typed >= 0),
  right_in_game integer CHECK (right_in_game >= 0),
  right_before integer CHECK (right_before >= 0),
  right_after integer CHECK (right_after >= 0),
  lost integer CHECK (lost >= 0),
  skipped integer CHECK (skipped >= 0),
  players_added integer NOT NULL DEFAULT 0 CHECK (players_added >= 0),
  facts_added integer NOT NULL DEFAULT 0 CHECK (facts_added >= 0),
  waiting integer CHECK (waiting >= 0),
  typed_nights integer CHECK (typed_nights >= 0),
  football_db date,
  note text CHECK (note IS NULL OR length(note) <= 500),
  CHECK ((right_after IS NULL) = (lost IS NULL) AND (lost IS NULL) = (skipped IS NULL) AND compared = (lost IS NOT NULL)),
  CHECK (NOT compared OR (base_label IS NOT NULL AND candidate_label IS NOT NULL AND base_label <> candidate_label AND right_typed IS NOT NULL AND right_before IS NOT NULL)),
  CHECK (right_in_game <= right_typed AND right_before <= right_typed AND right_after <= right_typed AND lost <= right_before AND right_after >= right_before - lost),
  CHECK (status <> 'updated' OR candidate_label IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS football_grid_answer_runs_ran_at_idx ON public.football_grid_answer_runs (ran_at DESC);
CREATE INDEX IF NOT EXISTS football_grid_answer_runs_candidate_idx ON public.football_grid_answer_runs (candidate_label) WHERE status = 'updated';
COMMENT ON COLUMN public.football_grid_answer_runs.compared IS 'The new set and the one in use were both measured on the same typed right names';
COMMENT ON COLUMN public.football_grid_answer_runs.lost IS 'Right names the one in use accepts that the new set would refuse';
COMMENT ON COLUMN public.football_grid_answer_runs.skipped IS 'Typed names in a square one of the two sets does not know: not measured';
ALTER TABLE public.football_grid_answer_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.football_grid_answer_runs FROM PUBLIC, anon, authenticated;
