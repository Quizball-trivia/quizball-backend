-- Kick Off: one live question per wording. Every way a question is switched on (the pool load, the daily check, a
-- person in HQ) goes through this trigger, so two sources cannot both publish the same question. One that would be
-- the second live copy stays off. Old live copies are left alone (HQ lists them as "Asked twice").
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The wording as a player reads it: same letters (NFC), case and spacing ignored (room.languages.ts sameText).
CREATE OR REPLACE FUNCTION public.zone_prompt_key(p text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$ SELECT lower(btrim(regexp_replace(normalize(coalesce(p, ''), NFC), '\s+', ' ', 'g'))) $$;

CREATE FUNCTION public.room_pool_zone_prompt_once() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  -- One lock for every Kick Off publisher: two transactions switching on the same wording cannot both miss each other.
  PERFORM pg_advisory_xact_lock(hashtext('zone_match:publish'));
  IF EXISTS (SELECT 1 FROM public.room_pool o
              WHERE o.game = 'zone_match' AND o.enabled AND o.item_id <> NEW.item_id
                AND public.zone_prompt_key(o.payload->'prompt'->>'en') = public.zone_prompt_key(NEW.payload->'prompt'->>'en')) THEN
    NEW.enabled := false;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.room_pool_zone_prompt_once() FROM PUBLIC;

CREATE TRIGGER room_pool_zone_prompt_once_insert BEFORE INSERT ON public.room_pool
  FOR EACH ROW WHEN (NEW.game = 'zone_match' AND NEW.enabled) EXECUTE FUNCTION public.room_pool_zone_prompt_once();
CREATE TRIGGER room_pool_zone_prompt_once_update BEFORE UPDATE OF enabled, payload ON public.room_pool
  FOR EACH ROW WHEN (NEW.game = 'zone_match' AND NEW.enabled
                     AND (NOT OLD.enabled OR OLD.payload->'prompt'->>'en' IS DISTINCT FROM NEW.payload->'prompt'->>'en'))
  EXECUTE FUNCTION public.room_pool_zone_prompt_once();
