-- Every Kick Off question by its wording in every language, live or not (content-checks.ts inKickOffPool). Only
-- statement in its file: built without blocking the pool.
CREATE INDEX CONCURRENTLY IF NOT EXISTS room_pool_zone_wordings ON public.room_pool USING gin (public.zone_prompt_keys(payload->'prompt'))
  WHERE game = 'zone_match';
