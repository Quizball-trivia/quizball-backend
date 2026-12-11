-- Rollback for 20261202100010_item_rarity_catalogue.sql.
-- The Season Set goes back to its stand-in ball (only while nobody has bought the new one through it).
UPDATE public.store_products
SET metadata = jsonb_set(metadata, '{contents}', '[{"slug":"zm_ball_goldfinal06","quantity":1},{"slug":"zm_cel_sky","quantity":1}]'::jsonb)
WHERE slug = 's3_season_set' AND type = 'chest'
  AND metadata->'contents' = '[{"slug":"zm_ball_season3","quantity":1},{"slug":"zm_cel_sky","quantity":1}]'::jsonb;

-- The phase 1 earn items, only where nobody owns one (earned items are kept otherwise; they stay inactive).
DELETE FROM public.store_products p
WHERE p.slug IN ('zm_ball_explorer', 'zm_ball_perfect', 'zm_ball_season3', 'card_anim_trophy_polish',
                 'avatar_socks_matchday', 'avatar_socks_ever_present_s3')
  AND NOT EXISTS (SELECT 1 FROM public.user_inventory ui WHERE ui.product_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM public.store_purchases sp WHERE sp.product_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM public.item_grant_receipts r WHERE r.product_id = p.id);

-- Metadata keys are additive and ignored by older code: `rarity`, `acquire`, `earn` may stay. To strip them:
-- UPDATE public.store_products SET metadata = metadata - 'acquire' - 'earn'
--   WHERE type IN ('cosmetic', 'avatar') AND slug NOT LIKE 'zm\_%' AND slug NOT LIKE 'card\_anim\_%' AND slug NOT LIKE 'profile\_frame\_%';
