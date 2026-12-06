-- Localized bots, part 1. A staged bot is a persistent roster bot that is not live yet: created and given its
-- backdated history while hidden from every player-facing surface (leaderboards, search, profiles and all bot
-- pickers only read 'persistent').
-- Activation flips ai_kind to 'persistent'. The new check is added NOT VALID; 20261206120100 validates it outside this
-- transaction so the users scan never holds the schema lock.
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_ai_kind_check;
ALTER TABLE public.users
  ADD CONSTRAINT users_ai_kind_check
  CHECK (ai_kind IN ('ephemeral', 'persistent', 'auction', 'staged')) NOT VALID;

-- A roster bot's schedule zone: localized bots carry their home city's IANA zone in schedule.tz; the original roster
-- has none and is Tbilisi. A zone this server's tzdata does not know falls back to Tbilisi instead of failing the
-- match-creation transaction that bumps the bot's daily counter.
CREATE OR REPLACE FUNCTION public.synthetic_bot_zone(p_schedule jsonb)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog
AS $$
DECLARE
  v_tz text := nullif(p_schedule->>'tz', '');
BEGIN
  IF v_tz IS NULL THEN
    RETURN 'Asia/Tbilisi';
  END IF;
  PERFORM now() AT TIME ZONE v_tz;
  RETURN v_tz;
EXCEPTION WHEN invalid_parameter_value THEN
  RETURN 'Asia/Tbilisi';
END;
$$;
