-- Football Top 10 can have a list of a player's own country once a week: whose day a run is. The days stand in public.daily_country_days
-- like those of the daily Tic Tac Toe. Nothing is switched on and no day is stored here.
-- Locks: public.tenable_runs ACCESS EXCLUSIVE, for the moment it takes to write the column and the rule down: no row is read or
-- rewritten. The rows are held against the rule by 20270102100700, which holds nobody up.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.tenable_runs ADD COLUMN IF NOT EXISTS market text NOT NULL DEFAULT '';
ALTER TABLE public.tenable_runs DROP CONSTRAINT IF EXISTS chk_tenable_runs_market;
ALTER TABLE public.tenable_runs ADD CONSTRAINT chk_tenable_runs_market CHECK (market ~ '^([a-z]{2,8})?$') NOT VALID;
COMMENT ON COLUMN public.tenable_runs.market IS 'Whose day the run is: a code of public.markets, empty for the world''s. Written once, at the start.';

INSERT INTO harness.policies (key, value, note) VALUES
  ('local-content.game.tenable.on', 'false', 'Top 10 has a list about the player''s country once a week, on Wednesdays. Works only while local-content.on is on, and only when local-content.game.tenable.cup says "counts" or "apart": whether such a run counts for the season cup. That is the owner''s decision, so it is not set here.')
ON CONFLICT (key) DO NOTHING;
