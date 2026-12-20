-- One row a night for Tic Tac Toe in HQ: what the nightly update of the answers checked, added and left waiting.
-- Counts only, never a name or an answer.
CREATE TABLE IF NOT EXISTS public.football_grid_answer_nights (
  night date PRIMARY KEY,
  ran_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL CHECK (status IN ('updated', 'nothing_new', 'stopped', 'failed')),
  note text CHECK (note IS NULL OR length(note) <= 500),
  version_label text,
  right_typed integer NOT NULL DEFAULT 0 CHECK (right_typed >= 0),
  right_in_game integer NOT NULL DEFAULT 0 CHECK (right_in_game >= 0),
  right_before integer NOT NULL DEFAULT 0 CHECK (right_before >= 0),
  right_after integer NOT NULL DEFAULT 0 CHECK (right_after >= 0),
  players_added integer NOT NULL DEFAULT 0 CHECK (players_added >= 0),
  facts_added integer NOT NULL DEFAULT 0 CHECK (facts_added >= 0),
  waiting integer NOT NULL DEFAULT 0 CHECK (waiting >= 0)
);
COMMENT ON COLUMN public.football_grid_answer_nights.right_typed IS 'Right names players typed that day, by our career records';
COMMENT ON COLUMN public.football_grid_answer_nights.right_in_game IS 'How many of them the game accepted when they were typed';
COMMENT ON COLUMN public.football_grid_answer_nights.right_before IS 'How many the answers accept before this update';
COMMENT ON COLUMN public.football_grid_answer_nights.right_after IS 'How many they accept after it';
ALTER TABLE public.football_grid_answer_nights ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.football_grid_answer_nights FROM PUBLIC, anon, authenticated;
