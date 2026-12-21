-- Rollback for 20261202160000_profile_stadium_products.sql. Touches only the rows that migration seeds.
-- Step 1 (always safe, keeps every purchase, earned stadium and equipped one): take the stadiums off sale. With
-- SEASON3_ITEMS_ENABLED off the backend also hides them on every surface.
UPDATE public.store_products
SET is_active = false
WHERE slug LIKE 'profile\_stadium\_%' AND type = 'cosmetic' AND metadata @> '{"game":"profile","slot":"stadium"}';

-- Step 2: delete the rows nobody owns, bought or earned (all of them on a local rehearsal).
DELETE FROM public.store_products p
WHERE p.slug LIKE 'profile\_stadium\_%' AND p.type = 'cosmetic' AND p.metadata @> '{"game":"profile","slot":"stadium"}'
  AND NOT EXISTS (SELECT 1 FROM public.user_inventory ui WHERE ui.product_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM public.store_purchases sp WHERE sp.product_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM public.item_grant_receipts r WHERE r.product_id = p.id);
