-- The function as it was (20261006110000_partner_dailies.sql).
CREATE OR REPLACE FUNCTION public.partner_daily_plays_follow_cancel() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.partner_daily_plays
  SET state = 'cancelled', end_cause = 'blocked', ended_at = clock_timestamp(), updated_at = clock_timestamp()
  WHERE play_id = NEW.id AND state = 'playing';
  RETURN NULL;
END;
$$;
