-- Star Outfits (owner 2026-12-31): the 30 Star Packs are sold for 25,000 coins each, no longer for money.
-- A server older than this one does not read `coinPrice` and goes on selling them for money until it is gone.
-- To change the price later: the same UPDATE with another number.
-- Rollback: supabase/rollbacks/20261231170000_star_outfits_for_coins_rollback.sql
SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  priced int;
BEGIN
  UPDATE public.store_products SET metadata = metadata || '{"coinPrice":25000}'::jsonb
  WHERE type = 'chest' AND metadata->>'starPack' = 'true';
  GET DIAGNOSTICS priced = ROW_COUNT;
  IF priced <> 30 THEN RAISE EXCEPTION '% Star Packs priced, not 30', priced; END IF;
END $$;
