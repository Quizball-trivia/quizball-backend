CREATE TABLE public.football_answer_facts (
  judge_version_id uuid NOT NULL REFERENCES public.football_grid_judge_versions(id),
  alias text NOT NULL CHECK (length(alias) BETWEEN 3 AND 160),
  player_id uuid NOT NULL REFERENCES public.football_players(id),
  source_id text NOT NULL,
  dob date NOT NULL,
  canonical text NOT NULL,
  excluded text[] NOT NULL DEFAULT '{}',
  source_ref text NOT NULL,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL CHECK (expires_at > reviewed_at AND expires_at <= reviewed_at + interval '31 days'),
  PRIMARY KEY (judge_version_id, alias)
);
CREATE INDEX football_answer_player_idx ON public.football_answer_facts(judge_version_id, player_id);
ALTER TABLE public.football_answer_facts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.football_answer_facts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.football_answer_facts TO service_role;
