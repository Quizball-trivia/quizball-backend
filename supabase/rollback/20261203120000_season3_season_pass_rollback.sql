-- Rollback for 20261203120000: the pass is taken off sale first (an older backend would read it as an empty chest), then
-- its row goes only if it was never bought (purchases keep their product).
UPDATE public.store_products SET is_active = false WHERE slug = 's3_season_pass';
DELETE FROM public.store_products p
WHERE p.slug = 's3_season_pass'
  AND NOT EXISTS (SELECT 1 FROM public.store_purchases sp WHERE sp.product_id = p.id);
