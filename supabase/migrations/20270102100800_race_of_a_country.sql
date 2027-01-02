-- Football Horserace can have a race with a player's own country once a week: whose day a run is. The days stand in public.daily_country_days
-- like those of the daily Tic Tac Toe. Nothing is switched on and no day is stored here.
-- Locks: public.football_race_runs ACCESS EXCLUSIVE, for the moment it takes to write the column and the rule down: no row is read or
-- rewritten. The rows are held against the rule by 20270102100900, which holds nobody up.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.football_race_runs ADD COLUMN IF NOT EXISTS market text NOT NULL DEFAULT '';
ALTER TABLE public.football_race_runs DROP CONSTRAINT IF EXISTS chk_football_race_runs_market;
ALTER TABLE public.football_race_runs ADD CONSTRAINT chk_football_race_runs_market CHECK (market ~ '^([a-z]{2,8})?$') NOT VALID;
COMMENT ON COLUMN public.football_race_runs.market IS 'Whose day the run is: a code of public.markets, empty for the world''s. Written once, at the start.';

INSERT INTO harness.policies (key, value, note) VALUES
  ('local-content.game.football-race.on', 'false', 'Horserace has a race with the player''s own country once a week, on Saturdays. Works only while local-content.on is on, and only when local-content.game.football-race.cup says "counts" or "apart": whether such a run counts for the season cup. That is the owner''s decision, so it is not set here.')
ON CONFLICT (key) DO NOTHING;
