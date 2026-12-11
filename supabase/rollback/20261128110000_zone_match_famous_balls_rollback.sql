-- Rollback for 20261128110000_zone_match_famous_balls.sql. Touches only the rows that migration seeds (slug AND the
-- same product: type and catalogue ids), never another product that happens to use one of these slugs.
--
-- Step 1 (always safe, keeps every purchase): take these items off sale. user_inventory and store_purchases may
-- reference them, so the rows stay.
UPDATE public.store_products
SET is_active = false
WHERE slug IN ('zm_ball_white74', 'zm_ball_lions90', 'zm_ball_flow26', 'zm_ball_zigzag54', 'zm_ball_amber66', 'zm_ball_goldribbons14', 'zm_ball_redpixels18', 'zm_ball_goldfinal10', 'zm_ball_goldwaves22', 'zm_ball_goldflow26', 'zm_bundle_vintage_classics')
  AND (
    (type = 'cosmetic' AND metadata @> '{"game":"zone_match","slot":"ball"}'
      AND metadata->>'itemId' IN ('white74', 'lions90', 'flow26', 'zigzag54', 'amber66', 'goldribbons14', 'redpixels18', 'goldfinal10', 'goldwaves22', 'goldflow26')
      AND slug = 'zm_ball_' || (metadata->>'itemId'))
    OR (slug = 'zm_bundle_vintage_classics' AND type = 'cosmetic_bundle'
      AND metadata @> '{"game":"zone_match","slot":"ball","bundleId":"vintageClassics"}')
  );

-- Step 2 (only if NOTHING was ever bought, e.g. a local rehearsal):
-- DELETE FROM public.store_products
--   WHERE slug IN ('zm_ball_white74', 'zm_ball_lions90', 'zm_ball_flow26', 'zm_ball_zigzag54', 'zm_ball_amber66', 'zm_ball_goldribbons14', 'zm_ball_redpixels18', 'zm_ball_goldfinal10', 'zm_ball_goldwaves22', 'zm_ball_goldflow26', 'zm_bundle_vintage_classics')
--     AND <the same product condition as step 1>
--     AND NOT EXISTS (SELECT 1 FROM public.user_inventory ui WHERE ui.product_id = store_products.id)
--     AND NOT EXISTS (SELECT 1 FROM public.store_purchases p WHERE p.product_id = store_products.id);
