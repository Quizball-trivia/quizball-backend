-- Rollback for 20261128150001_card_animations.sql. Touches only the rows that migration seeds (slug AND profile
-- card-animation metadata).
--
-- Step 1 (always safe, keeps every purchase and every saved choice): take the card animations off sale. user_inventory
-- and store_purchases may reference them, so the rows stay; the backend shows nobody's animation while
-- SEASON3_ITEMS_ENABLED is off.
UPDATE public.store_products
SET is_active = false
WHERE slug IN ('card_anim_nod', 'card_anim_keepy_ups', 'card_anim_big_wave', 'card_anim_groove', 'card_anim_header_juggle', 'card_anim_flex', 'card_anim_headphones', 'card_anim_finger_spin', 'card_anim_rainbow_flick', 'card_anim_somersault', 'card_anim_bundle_ball_skills')
  AND type IN ('cosmetic', 'cosmetic_bundle')
  AND metadata @> '{"game":"profile","slot":"card_animation"}';

-- Step 2 (only if NOTHING was ever bought, e.g. a local rehearsal):
-- DELETE FROM public.store_products
--   WHERE slug IN ('card_anim_nod', 'card_anim_keepy_ups', 'card_anim_big_wave', 'card_anim_groove', 'card_anim_header_juggle', 'card_anim_flex', 'card_anim_headphones', 'card_anim_finger_spin', 'card_anim_rainbow_flick', 'card_anim_somersault', 'card_anim_bundle_ball_skills')
--     AND type IN ('cosmetic', 'cosmetic_bundle')
--     AND metadata @> '{"game":"profile","slot":"card_animation"}'
--     AND NOT EXISTS (SELECT 1 FROM public.user_inventory ui WHERE ui.product_id = store_products.id)
--     AND NOT EXISTS (SELECT 1 FROM public.store_purchases p WHERE p.product_id = store_products.id);
-- DROP TABLE IF EXISTS public.user_profile_loadouts;
