-- Who has begun a country's day of Played for Both plays its ten pairs to the end, by the footballer list they were made from. Only the
-- country's few pairs stand in daily_country_days, the others are the world's of that date. So when the world's day is changed or
-- deleted, by whatever program, the country's day made beside it keeps the old one with it (content.beside). It cannot be started from
-- then on (shared-player-daily.countries.ts). A day that has not opened is put beside the new one, or made again, by HQ.
-- Locks: public.shared_player_days SHARE ROW EXCLUSIVE for the moment it takes to write the trigger down.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

-- As in 20261231391000; but the world's day may be written beside a country's once, also when it has opened.
CREATE OR REPLACE FUNCTION public.daily_country_day_stays() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  begun boolean := OLD.day <= (clock_timestamp() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date;
BEGIN
  IF TG_OP = 'DELETE' AND OLD.content ? 'reserved' THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.game, NEW.market, NEW.day, NEW.number, NEW.content_version, CASE WHEN OLD.content ? 'beside' THEN NEW.content ELSE NEW.content - 'beside' END) IS NOT DISTINCT FROM (OLD.game, OLD.market, OLD.day, OLD.number, OLD.content_version, OLD.content) THEN RETURN NEW; END IF;
  -- The runs of 'grid-daily' stand in public.grid_daily_runs, and so in every game with countries' days.
  IF NOT begun THEN EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE market = $1 AND day = $2)', replace(OLD.game, '-', '_') || '_runs') INTO begun USING OLD.market, OLD.day; END IF;
  IF begun THEN RAISE EXCEPTION 'The day % of % for % has opened and stays as it is; take it out instead', OLD.day, OLD.game, OLD.market; END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

CREATE OR REPLACE FUNCTION public.shared_player_day_kept_beside() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.day = OLD.day AND NEW.content_version = OLD.content_version THEN RETURN NULL; END IF;
  UPDATE public.daily_country_days SET content = content || jsonb_build_object('beside', OLD.pairs)
   WHERE game = 'shared-player' AND day = OLD.day AND content ->> 'world' = OLD.content_version::text AND NOT content ? 'beside';
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS shared_player_day_kept_beside ON public.shared_player_days;
CREATE TRIGGER shared_player_day_kept_beside AFTER UPDATE OR DELETE ON public.shared_player_days
  FOR EACH ROW EXECUTE FUNCTION public.shared_player_day_kept_beside();
