-- Rollback for 20261202150000_store_content_wave_1201.sql. Touches only the rows that migration seeds (slug AND the same
-- product: a cosmetic in one of its slots), never another product that happens to use one of these slugs.
--
-- Step 1 (always safe, keeps every purchase): take these items off sale. user_inventory and store_purchases may
-- reference them, so the rows stay.
UPDATE public.store_products
SET is_active = false
WHERE slug IN ('zm_cel_phone', 'zm_cel_robot', 'zm_cel_cradle', 'zm_cel_ear', 'zm_cel_archer', 'zm_cel_cornerflag', 'card_anim_knee_juggle', 'card_anim_laces_stall', 'card_anim_chest_trap', 'card_anim_rabona_lift', 'card_anim_shoulder_roll', 'card_anim_scorpion_kick', 'profile_frame_kit_colombia', 'profile_frame_kit_chile', 'profile_frame_kit_mexico', 'profile_frame_kit_turkey', 'profile_frame_kit_peru', 'profile_frame_kit_uruguay', 'profile_frame_kit_italy', 'profile_frame_kit_portugal', 'profile_frame_kit_spain', 'profile_frame_kit_brazil', 'profile_frame_kit_georgia', 'profile_frame_kit_argentina')
  AND type = 'cosmetic' AND metadata->>'slot' IN ('celebration', 'card_animation', 'frame');

-- Step 2 (only if NOTHING was ever bought, e.g. a local rehearsal):
-- DELETE FROM public.store_products
--   WHERE <the same condition as step 1>
--     AND NOT EXISTS (SELECT 1 FROM public.user_inventory ui WHERE ui.product_id = store_products.id)
--     AND NOT EXISTS (SELECT 1 FROM public.store_purchases p WHERE p.product_id = store_products.id);
