-- Season 3 real-money chests: store_products.type gains 'chest'. Own file (only the store_products lock), swapped NOT
-- VALID; 20261129120100 validates it. Set: 120000 (this), 120010 (log event type), 120020 (purchase columns),
-- 120030 (webhook-event table), 120050 (inactive catalogue), 120100/120110 (validate).
--
-- Rollback: supabase/rollback/20261129120050_store_coin_packs_chests_rollback.sql
ALTER TABLE public.store_products
  DROP CONSTRAINT IF EXISTS store_products_type_check;
ALTER TABLE public.store_products
  ADD CONSTRAINT store_products_type_check
  CHECK (type IN ('coin_pack', 'ticket_pack', 'avatar', 'chance_card', 'helpline', 'helpline_pack', 'cosmetic', 'cosmetic_bundle', 'chest'))
  NOT VALID;
