-- A reviewed assertion about a sealed answer list, never a change to the answers.
-- 'list' covers one exact clue; 'career' covers one player's complete family of clues.
CREATE TABLE public.football_grid_coverage (
  judge_version_id uuid NOT NULL REFERENCES public.football_grid_judge_versions(id),
  scope text NOT NULL CHECK (scope IN ('list','career')),
  subject_id uuid NOT NULL,
  family text NOT NULL CHECK (family IN ('club','league','country','manager','teammate','trophy_award','wildcard')),
  source_ref text NOT NULL CHECK (length(trim(source_ref)) BETWEEN 3 AND 500),
  reviewer text NOT NULL CHECK (length(trim(reviewer)) BETWEEN 1 AND 120),
  member_count integer NOT NULL CHECK (member_count > 0),
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL CHECK (expires_at > reviewed_at AND expires_at <= reviewed_at + interval '31 days'),
  PRIMARY KEY (judge_version_id, scope, subject_id, family)
);
ALTER TABLE public.football_grid_coverage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.football_grid_coverage FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.football_grid_coverage TO service_role;
