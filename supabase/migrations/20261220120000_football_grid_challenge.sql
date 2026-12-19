-- Tic Tac Toe "Prove it" (a trial behind FOOTBALL_GRID_CHALLENGE_ENABLED): a player who doubts the rival knew the
-- footballer they named may challenge that answer once per series; the rival answers a quick quiz about the
-- footballer and the square is cleared if they fail.
--
-- Additive only. With the flag off the backend reads and writes neither the column nor the table.

-- No CHECK on the new column: like draw_offer, so adding it never scans the live matches table.
ALTER TABLE public.football_grid_matches
  ADD COLUMN IF NOT EXISTS challenge jsonb;

-- One row per challenge: who doubted whom, the quiz with its answer key (never sent to clients), and how it ended.
CREATE TABLE IF NOT EXISTS public.football_grid_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id uuid NOT NULL REFERENCES public.football_grid_matches(match_id) ON DELETE CASCADE,
  series_id uuid,
  challenger_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  target_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  cell_index smallint NOT NULL CHECK (cell_index BETWEEN 0 AND 8),
  football_player_id uuid NOT NULL REFERENCES public.football_players(id) ON DELETE RESTRICT,
  pending_win boolean NOT NULL DEFAULT false,
  questions jsonb NOT NULL CHECK (jsonb_typeof(questions) = 'array'),
  answer_key jsonb NOT NULL CHECK (jsonb_typeof(answer_key) = 'array'),
  picks jsonb CHECK (picks IS NULL OR jsonb_typeof(picks) = 'array'),
  outcome text NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'passed', 'failed', 'timeout', 'void')),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CHECK ((outcome = 'pending') = (resolved_at IS NULL))
);

-- One challenge per player per game, and per series when the game belongs to one.
CREATE UNIQUE INDEX IF NOT EXISTS football_grid_challenges_match_challenger_uidx
  ON public.football_grid_challenges (match_id, challenger_user_id);
CREATE UNIQUE INDEX IF NOT EXISTS football_grid_challenges_series_challenger_uidx
  ON public.football_grid_challenges (series_id, challenger_user_id) WHERE series_id IS NOT NULL;
-- At most one undecided challenge per game.
CREATE UNIQUE INDEX IF NOT EXISTS football_grid_challenges_one_pending_uidx
  ON public.football_grid_challenges (match_id) WHERE outcome = 'pending';

ALTER TABLE public.football_grid_challenges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.football_grid_challenges FROM PUBLIC, anon, authenticated;
