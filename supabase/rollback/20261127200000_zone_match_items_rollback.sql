-- Rollback for 20261127200000_zone_match_items.sql and its set (200010 intent columns, 200020 tables + seeds,
-- 200100 validate, 200200 index).
--
-- Step 1 (always safe, keeps every purchase): take the Quiz Match items off sale. Rows stay — user_inventory,
-- store_purchases and zone_item_spends reference them — and the widened CHECK stays with them. The backend's tolerant
-- readers skip these types. Do NOT roll the backend back below the tolerant-readers version once any game item was
-- bought or granted (starter gift): an older backend's GET /store/inventory fails on those inventory rows.
UPDATE public.store_products
SET is_active = false
WHERE type IN ('helpline', 'helpline_pack', 'cosmetic', 'cosmetic_bundle')
  AND metadata->>'game' = 'zone_match';

-- Step 2 (only if NOTHING was ever bought or granted, e.g. a local/staging rehearsal; roll the backend back first):
-- DELETE FROM public.store_products
--   WHERE type IN ('helpline', 'helpline_pack', 'cosmetic', 'cosmetic_bundle') AND metadata->>'game' = 'zone_match'
--     AND NOT EXISTS (SELECT 1 FROM public.user_inventory ui WHERE ui.product_id = store_products.id)
--     AND NOT EXISTS (SELECT 1 FROM public.store_purchases p WHERE p.product_id = store_products.id);
-- DROP TABLE IF EXISTS public.zone_item_spends;
-- DROP TABLE IF EXISTS public.user_game_loadouts;
-- DROP TABLE IF EXISTS public.user_item_grants;
-- DROP INDEX IF EXISTS public.uq_store_purchases_user_request;
-- ALTER TABLE public.store_purchases DROP COLUMN IF EXISTS request_slug, DROP COLUMN IF EXISTS request_id;
-- ALTER TABLE public.store_products DROP CONSTRAINT IF EXISTS store_products_type_check;
-- ALTER TABLE public.store_products ADD CONSTRAINT store_products_type_check
--   CHECK (type IN ('coin_pack', 'ticket_pack', 'avatar', 'chance_card'));
