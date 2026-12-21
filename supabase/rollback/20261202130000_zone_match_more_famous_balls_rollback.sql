-- Rollback for 20261202130000_zone_match_more_famous_balls.sql. Touches only the rows that migration seeds (slug AND
-- the same product: type and catalogue ids), never another product that happens to use one of these slugs.
--
-- Step 1 (always safe, keeps every purchase): take these items off sale. user_inventory and store_purchases may
-- reference them, so the rows stay.
UPDATE public.store_products
SET is_active = false
WHERE slug IN ('zm_ball_streaks16', 'zm_ball_silverstream00', 'zm_ball_snoworange', 'zm_ball_orbits94', 'zm_ball_silversweep04', 'zm_ball_dots08', 'zm_ball_brushstrokes12', 'zm_ball_lines20', 'zm_ball_wings24', 'zm_ball_redstars08', 'zm_ball_laceup30', 'zm_ball_silverstars11')
  AND type = 'cosmetic' AND metadata @> '{"game":"zone_match","slot":"ball"}'
  AND metadata->>'itemId' IN ('streaks16', 'silverstream00', 'snoworange', 'orbits94', 'silversweep04', 'dots08', 'brushstrokes12', 'lines20', 'wings24', 'redstars08', 'laceup30', 'silverstars11')
  AND slug = 'zm_ball_' || (metadata->>'itemId');

-- Step 2 (only if NOTHING was ever bought, e.g. a local rehearsal):
-- DELETE FROM public.store_products
--   WHERE <the same condition as step 1>
--     AND NOT EXISTS (SELECT 1 FROM public.user_inventory ui WHERE ui.product_id = store_products.id)
--     AND NOT EXISTS (SELECT 1 FROM public.store_purchases p WHERE p.product_id = store_products.id);
