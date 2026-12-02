-- Rollback for 20261201100010_profile_frames_products.sql. Touches only the rows that migration seeds.
-- Step 1 (always safe, keeps every purchase and every equipped frame): take the frames off sale. With
-- SEASON3_ITEMS_ENABLED off the backend also hides every non-Weekend-League frame on every surface.
UPDATE public.store_products
SET is_active = false
WHERE slug LIKE 'profile\_frame\_%' AND type = 'cosmetic' AND metadata @> '{"game":"profile","slot":"frame"}';

-- Step 2 (only if NOTHING was ever bought, e.g. a local rehearsal):
-- DELETE FROM public.store_products
--   WHERE slug LIKE 'profile\_frame\_%' AND type = 'cosmetic' AND metadata @> '{"game":"profile","slot":"frame"}'
--     AND NOT EXISTS (SELECT 1 FROM public.user_inventory ui WHERE ui.product_id = store_products.id)
--     AND NOT EXISTS (SELECT 1 FROM public.store_purchases p WHERE p.product_id = store_products.id);
