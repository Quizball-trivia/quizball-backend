-- A country's own day of the daily Tic Tac Toe: whose day a run is, and one place that says which boards are any day's. The days
-- themselves and their switches are there since 20261231180000. Nothing is switched on and no day is stored here.
-- Locks: public.grid_daily_runs ACCESS EXCLUSIVE, for the moment it takes to write the column and the rule down: no row is read or
-- rewritten. The rows are held against the rule by 20270102100100, which holds nobody up.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.grid_daily_runs ADD COLUMN IF NOT EXISTS market text NOT NULL DEFAULT '';
ALTER TABLE public.grid_daily_runs DROP CONSTRAINT IF EXISTS chk_grid_daily_runs_market;
ALTER TABLE public.grid_daily_runs ADD CONSTRAINT chk_grid_daily_runs_market CHECK (market ~ '^([a-z]{2,8})?$') NOT VALID;
COMMENT ON COLUMN public.grid_daily_runs.market IS 'Whose day the run is: a code of public.markets, empty for the world''s. Written once, at the start.';

-- A closed day's answers are public, so a board that is any day's is never dealt online and never a day a second time. Reserved
-- days (board.reserved) and days that were taken out are in it too.
CREATE OR REPLACE VIEW public.grid_daily_boards WITH (security_invoker = true) AS
  SELECT day, ''::text AS market, board ->> 'boardId' AS board_id, board ->> 'checksum' AS checksum FROM public.grid_daily_days
  UNION ALL
  SELECT day, market, content ->> 'boardId', content ->> 'checksum' FROM public.daily_country_days WHERE game = 'grid-daily';
REVOKE ALL ON public.grid_daily_boards FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.grid_daily_boards TO service_role;

-- As in 20261231180000, and three things more. A day that is only reserved was never shown to anybody, so it can still be dropped after its
-- date. The clock is read when the row is held, not when the transaction began: one begun before midnight must not take a day that is
-- played by now for one that is still to come. And a day somebody has a run of stays whatever the clock says.
CREATE OR REPLACE FUNCTION public.daily_country_day_stays() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  begun boolean := OLD.day <= (clock_timestamp() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date;
BEGIN
  IF TG_OP = 'DELETE' AND OLD.content ? 'reserved' THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.game, NEW.market, NEW.day, NEW.number, NEW.content_version, NEW.content) IS NOT DISTINCT FROM (OLD.game, OLD.market, OLD.day, OLD.number, OLD.content_version, OLD.content) THEN RETURN NEW; END IF;
  -- The runs of 'grid-daily' stand in public.grid_daily_runs, and so in every game with countries' days.
  IF NOT begun THEN EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE market = $1 AND day = $2)', replace(OLD.game, '-', '_') || '_runs') INTO begun USING OLD.market, OLD.day; END IF;
  IF begun THEN RAISE EXCEPTION 'The day % of % for % has opened and stays as it is; take it out instead', OLD.day, OLD.game, OLD.market; END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
