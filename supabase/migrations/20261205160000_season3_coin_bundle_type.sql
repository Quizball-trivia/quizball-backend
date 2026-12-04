-- Season 3 coin bundles (W2): store_products.type gains 'coin_bundle' (a bundle bought with coins: mixed slots and
-- games, an optional pick, an optional once-per-account / once-per-season limit shared with the cash bundles through
-- store_chest_claims). Own file (only the store_products lock), swapped NOT VALID; 20261205160020 validates it.
-- Set: 160000 (this), 160010 (catalogue), 160020 (validate).
-- Rollback: supabase/rollback/20261205160000_season3_coin_bundle_type_rollback.sql
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.store_products
  DROP CONSTRAINT IF EXISTS store_products_type_check;
ALTER TABLE public.store_products
  ADD CONSTRAINT store_products_type_check
  CHECK (type IN ('coin_pack', 'ticket_pack', 'avatar', 'chance_card', 'helpline', 'helpline_pack', 'cosmetic', 'cosmetic_bundle', 'chest', 'coin_bundle'))
  NOT VALID;
