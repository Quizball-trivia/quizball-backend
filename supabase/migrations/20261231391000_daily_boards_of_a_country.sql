-- A country's own day of the daily Tic Tac Toe: whose day a run is, and one place that says which boards are any day's. The days
-- themselves and their switches are there since 20261231180000. Nothing is switched on and no day is stored here.
-- Locks: public.grid_daily_runs ACCESS EXCLUSIVE, for the moment it takes to write the column and the rule down: no row is read or
-- rewritten. The rows are held against the rule by 20261231391100, which holds nobody up.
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

-- As in 20261231180000; but a day that is only reserved was never shown to anybody, so it can still be dropped after its date.
CREATE OR REPLACE FUNCTION public.daily_country_day_stays() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  today date := (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date;
BEGIN
  IF OLD.day <= today AND NOT (TG_OP = 'DELETE' AND OLD.content ? 'reserved') AND (TG_OP = 'DELETE'
      OR (NEW.game, NEW.market, NEW.day, NEW.number, NEW.content_version, NEW.content) IS DISTINCT FROM (OLD.game, OLD.market, OLD.day, OLD.number, OLD.content_version, OLD.content)) THEN
    RAISE EXCEPTION 'The day % of % for % has opened and stays as it is; take it out instead', OLD.day, OLD.game, OLD.market;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
