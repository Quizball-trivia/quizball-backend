CREATE TABLE public.football_career_snapshot (
  judge_version_id uuid NOT NULL REFERENCES public.football_grid_judge_versions(id),
  player_id uuid NOT NULL REFERENCES public.football_players(id),
  source_id text NOT NULL,
  dob date NOT NULL,
  release text NOT NULL,
  proof jsonb NOT NULL CHECK (jsonb_typeof(proof) = 'object'),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (judge_version_id,player_id)
);
ALTER TABLE public.football_career_snapshot ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.football_career_snapshot FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.football_career_snapshot TO service_role;
