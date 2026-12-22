-- Which Tic Tac Toe clues a footballer's dated career makes impossible (never at the club, never there in the same
-- season, no title in his seasons). Published by the private career store and never derived from the answer lists.
-- A clue without a bit, a footballer without a row and an expired row all mean "unknown": the move is checked as before.
CREATE TABLE public.football_grid_ruled_out_clues (
  clue_key text PRIMARY KEY,
  bit integer NOT NULL UNIQUE CHECK (bit >= 0 AND bit < 4096)
);
CREATE TABLE public.football_grid_ruled_out (
  player_id uuid PRIMARY KEY REFERENCES public.football_players(id) ON DELETE CASCADE,
  source_id text NOT NULL,
  dob date NOT NULL,
  release text NOT NULL,
  clues bit varying(4096) NOT NULL,
  expires_at timestamptz NOT NULL
);
ALTER TABLE public.football_grid_ruled_out_clues ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.football_grid_ruled_out ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.football_grid_ruled_out_clues FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.football_grid_ruled_out FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.football_grid_ruled_out_clues TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.football_grid_ruled_out TO service_role;
