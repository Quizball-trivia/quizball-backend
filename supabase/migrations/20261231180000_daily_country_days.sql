-- A daily game can have a day of its own for a country (a code of public.markets). The player opens the same game; a
-- country without a day plays the world's. The run stays in the game's own run table and says whose day it was, so the
-- streak, the coins and everything that counts runs see one daily as before. Off until somebody turns it on in HQ.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.daily_country_days (
  -- The game's own daily key: 'grid-daily'.
  game text NOT NULL,
  market text NOT NULL,
  day date NOT NULL,
  number integer NOT NULL,
  content_version bigint NOT NULL,
  -- What the world's day of the same game keeps in its own table, e.g. {boardId, checksum}.
  content jsonb NOT NULL,
  -- Taken out because something in it is wrong: nobody new gets it, who has started it plays it to the end.
  out_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game, market, day),
  CONSTRAINT chk_daily_country_days_game CHECK (game ~ '^[a-z0-9-]{1,40}$'),
  CONSTRAINT chk_daily_country_days_market CHECK (market ~ '^[a-z]{2,8}$'),
  CONSTRAINT chk_daily_country_days_number CHECK (number > 0),
  CONSTRAINT chk_daily_country_days_content_version CHECK (content_version > 0),
  CONSTRAINT chk_daily_country_days_content CHECK (jsonb_typeof(content) = 'object'),
  CONSTRAINT chk_daily_country_days_board CHECK (game <> 'grid-daily' OR (content->>'boardId' IS NOT NULL AND content->>'checksum' IS NOT NULL))
);
-- No Tic Tac Toe board is a country's day twice, in any country.
CREATE UNIQUE INDEX IF NOT EXISTS uq_daily_country_days_board
  ON public.daily_country_days ((content->>'checksum')) WHERE game = 'grid-daily';

-- A day that has opened somewhere is never changed: somebody may have it. It can only be taken out.
CREATE OR REPLACE FUNCTION public.daily_country_day_stays() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  today date := (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date;
BEGIN
  IF OLD.day <= today AND (TG_OP = 'DELETE'
      OR (NEW.game, NEW.market, NEW.day, NEW.number, NEW.content_version, NEW.content) IS DISTINCT FROM (OLD.game, OLD.market, OLD.day, OLD.number, OLD.content_version, OLD.content)) THEN
    RAISE EXCEPTION 'The day % of % for % has opened and stays as it is; take it out instead', OLD.day, OLD.game, OLD.market;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
DROP TRIGGER IF EXISTS daily_country_day_stays ON public.daily_country_days;
CREATE TRIGGER daily_country_day_stays BEFORE UPDATE OR DELETE ON public.daily_country_days
  FOR EACH ROW EXECUTE FUNCTION public.daily_country_day_stays();
DROP TRIGGER IF EXISTS set_daily_country_days_updated_at ON public.daily_country_days;
CREATE TRIGGER set_daily_country_days_updated_at BEFORE UPDATE ON public.daily_country_days
  FOR EACH ROW EXECUTE FUNCTION public.trigger_set_updated_at();

ALTER TABLE public.daily_country_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.daily_country_days FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.daily_country_days TO service_role;

-- Whose day the run is: '' the world's. Written once, at the start.
ALTER TABLE public.grid_daily_runs ADD COLUMN IF NOT EXISTS market text NOT NULL DEFAULT '';

INSERT INTO harness.policies (key, value, note) VALUES
  ('local-content.on', 'false', 'A country''s own day in the daily games. Off: everybody who starts a daily gets the world''s day. Each game and each country also has a switch of its own; all three must be on.'),
  ('local-content.game.grid-daily.on', 'false', 'The daily Tic Tac Toe can be a country''s own board. Works only while local-content.on is on.')
ON CONFLICT (key) DO NOTHING;
INSERT INTO harness.policies (key, value, note)
SELECT 'local-content.market.' || code || '.on', 'false', 'Daily games show ' || name || ' its own days. Works only while local-content.on is on.' FROM public.markets
ON CONFLICT (key) DO NOTHING;
