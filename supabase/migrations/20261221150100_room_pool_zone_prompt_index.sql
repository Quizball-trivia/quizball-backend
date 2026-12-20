-- The live Kick Off questions by wording, for the one-live-copy trigger. Not unique: old live copies may exist.
-- Only statement in its file: built without blocking the pool.
CREATE INDEX CONCURRENTLY IF NOT EXISTS room_pool_zone_prompt ON public.room_pool (public.zone_prompt_key(payload->'prompt'->>'en'))
  WHERE game = 'zone_match' AND enabled;
