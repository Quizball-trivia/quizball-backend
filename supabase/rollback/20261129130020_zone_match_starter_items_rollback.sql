-- Rollback for 20261129130020_zone_match_starter_items.sql. Touches only the rows that migration seeds (slug AND the
-- same product: type, slot and item id), never another product that happens to use one of these slugs.
--
-- Step 1 (always safe, keeps every purchase): take these items off sale. user_inventory and store_purchases may
-- reference them, so the rows stay.
UPDATE public.store_products
SET is_active = false
WHERE type = 'cosmetic' AND metadata @> '{"game":"zone_match","rarity":"starter"}'
  AND (
    (slug IN ('zm_ball_classicred', 'zm_ball_classicblue', 'zm_ball_classicgreen', 'zm_ball_classicblack')
      AND metadata->>'slot' = 'ball' AND slug = 'zm_ball_' || (metadata->>'itemId'))
    OR (slug IN ('zm_tifo_flag_wave', 'zm_tifo_paper_rain', 'zm_tifo_scarf_twirl', 'zm_tifo_big_clap')
      AND metadata->>'slot' = 'tifo' AND slug = 'zm_tifo_' || replace(metadata->>'itemId', '-', '_'))
  );

-- Step 2 (only if NOTHING was ever bought, e.g. a local rehearsal):
-- DELETE FROM public.store_products
--   WHERE <the same product condition as step 1>
--     AND NOT EXISTS (SELECT 1 FROM public.user_inventory ui WHERE ui.product_id = store_products.id)
--     AND NOT EXISTS (SELECT 1 FROM public.store_purchases p WHERE p.product_id = store_products.id);
