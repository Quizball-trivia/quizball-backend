-- Web reviews of unresolved pairs. Never rewrite a past attempt or change a player's aliases.
CREATE TABLE public.football_grid_reviewed_checks (
  source_id text NOT NULL,
  dob date NOT NULL,
  canonical text NOT NULL,
  first_key text NOT NULL,
  second_key text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('accept','reject','clarify')),
  source_url text NOT NULL CHECK (source_url LIKE 'https://%' AND length(source_url)<=500),
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  CHECK (first_key < second_key),
  CHECK (decision <> 'reject' OR expires_at IS NOT NULL),
  PRIMARY KEY (source_id, dob, first_key, second_key)
);
ALTER TABLE public.football_grid_reviewed_checks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.football_grid_reviewed_checks FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.football_grid_reviewed_checks TO service_role;

-- The midfield rule includes prior attacking and central midfield appearances.
INSERT INTO public.football_grid_reviewed_checks
  (source_id,dob,canonical,first_key,second_key,decision,source_url,expires_at)
VALUES
 ('412363','2001-01-09','Rodrygo','country:br','wildcard:position-mid','accept',
 'https://www.managingmadrid.com/2022/12/3/23490436/rodrygo-and-eder-militao-feature-in-brazils-1-0-loss-to-cameroon',NULL),
 ('411295','1996-12-14','Raphinha','country:br','wildcard:position-mid','accept',
 'https://www.mundodeportivo.com/futbol/fc-barcelona/20240309/1002205516/futbol-fc-barcelona.html',NULL),
 -- Le Havre was in Ligue 2. Recheck after the transfer window opens.
 ('171424','1991-02-21','Riyad Mahrez','league:ligue-1','manager:claudio-ranieri','reject',
 'https://www.fotmob.com/players/278343/riyad-mahrez','2027-01-01 00:00:00+00'),
 -- The submitted spelling belongs to another real player. Do not award the near match.
 ('168683','1989-06-23','Forbes','league:belgian-pro-league','wildcard:position-fwd','clarify',
 'https://www.clubbrugge.be/en/teams/a-kern/players/carlos-forbs',NULL),
 ('525254','1995-06-17','David Luís','country:br','manager:maurizio-sarri','clarify',
 'https://www.chelseafc.com/en/news/article/david-luiz-departs-chelsea-for-arsenal',NULL);
