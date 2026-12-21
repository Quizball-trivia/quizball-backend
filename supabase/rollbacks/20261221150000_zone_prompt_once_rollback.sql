-- Undoes 20261221150000_zone_prompt_once.sql and 20261221150100_room_pool_zone_prompt_index.sql (not zone_prompt_key,
-- which the current code calls). The pool keeps its rows.
-- The index first, without blocking the pool (outside a transaction), then the triggers.
DROP INDEX CONCURRENTLY IF EXISTS public.room_pool_zone_prompt;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DROP TRIGGER IF EXISTS room_pool_zone_prompt_once_insert ON public.room_pool;
DROP TRIGGER IF EXISTS room_pool_zone_prompt_once_update ON public.room_pool;
DROP FUNCTION IF EXISTS public.room_pool_zone_prompt_once();
-- zone_prompt_key stays: the pool load and the daily check call it. It goes with the full rollback below it only.
COMMIT;
