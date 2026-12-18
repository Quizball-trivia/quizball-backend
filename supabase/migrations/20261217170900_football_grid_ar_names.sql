-- The judge roster is frozen. Keep localized display names separate from eligibility.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
CREATE TABLE IF NOT EXISTS public.football_grid_ar_names (
  football_player_id uuid PRIMARY KEY REFERENCES public.football_players(id) ON DELETE CASCADE,
  name_ar text NOT NULL CHECK (length(name_ar) BETWEEN 1 AND 160)
);
ALTER TABLE public.football_grid_ar_names ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.football_grid_ar_names FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.football_grid_ar_names TO service_role;
