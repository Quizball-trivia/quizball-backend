-- Undo of 20261224220000_market_mix: every category is as likely as another again. The added markets go too, unless some
-- category was given one since.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE OR REPLACE FUNCTION harness.kick_off_first() RETURNS SETOF uuid
LANGUAGE sql STABLE
SET search_path = public, harness, pg_temp
AS $$ SELECT s.category_id FROM harness.steering s WHERE s.priority = 'boost' $$;
DROP TABLE IF EXISTS public.market_mix;
DELETE FROM public.markets m
 WHERE m.code IN ('us', 'in', 'arab', 'latam', 'de', 'fr', 'it', 'pt', 'nl', 'nord', 'gr', 'id')
   AND NOT EXISTS (SELECT 1 FROM public.categories c WHERE c.market = m.code);
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261224220000';
  END IF;
END $$;
COMMIT;
