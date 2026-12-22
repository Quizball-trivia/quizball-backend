-- Career sheets for the Tic Tac Toe answer check: what a footballer's or manager's Wikipedia page says about his career,
-- published by the private career store. The check reads them before it pays for a web search. A missing or expired
-- sheet means "unknown": the move is checked by web search as before.
CREATE TABLE public.football_grid_sheets (
  key text PRIMARY KEY CHECK (key ~ '^(player:[0-9a-f-]{36}|manager:[a-z0-9-]+)$'),
  page_url text NOT NULL CHECK (page_url ~ '^https://en[.]wikipedia[.]org/wiki/.' AND length(page_url) <= 500),
  observed_at timestamptz NOT NULL,
  digest text NOT NULL,
  sheet jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);
ALTER TABLE public.football_grid_sheets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.football_grid_sheets FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.football_grid_sheets TO service_role;
