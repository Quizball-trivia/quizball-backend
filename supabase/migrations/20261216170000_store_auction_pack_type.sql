-- Auction packs (owner 2026-12-16): store_products.type gains 'auction_pack' (a pack sold alone, or every paid pack at
-- once). Own file (only the store_products lock), swapped NOT VALID; 20261216170030 validates it.
-- Set: 170000 (this), 170010 (entitlements), 170020 (inactive catalogue), 170030 (validate).
--
-- Rollback: supabase/rollback/20261216170000_auction_packs_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.store_products
  DROP CONSTRAINT IF EXISTS store_products_type_check;
ALTER TABLE public.store_products
  ADD CONSTRAINT store_products_type_check
  CHECK (type IN ('coin_pack', 'ticket_pack', 'avatar', 'chance_card', 'helpline', 'helpline_pack', 'cosmetic', 'cosmetic_bundle', 'chest', 'auction_pack'))
  NOT VALID;
