-- Rollback for 20261202140030: the Road ball goes only where nobody holds it; the Season Set ball gets its Road path back.
DELETE FROM public.store_products p
WHERE p.slug = 'zm_ball_season3_road'
  AND NOT EXISTS (SELECT 1 FROM public.user_inventory ui WHERE ui.product_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM public.item_grant_receipts r WHERE r.product_id = p.id);
UPDATE public.store_products
SET metadata = metadata || '{"acquire":"both","earn":{"source":"road","level":40,"season":3,"store":true}}'::jsonb,
    description = '{"en":"Season Set, or Season Road level 40"}'::jsonb
WHERE slug = 'zm_ball_season3' AND NOT EXISTS (SELECT 1 FROM public.store_products WHERE slug = 'zm_ball_season3_road');
