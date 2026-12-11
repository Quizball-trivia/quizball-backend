-- Rollback for 20261211150010_season2_award_frames.sql. The products are inactive and reward-only; only the season
-- awards job grants them. Only where none was granted:
-- DELETE FROM public.store_products
--   WHERE slug LIKE 'avatar\_frame\_s2\_%' AND type = 'avatar' AND metadata @> '{"rewardOnly":true}'
--     AND NOT EXISTS (SELECT 1 FROM public.user_inventory ui WHERE ui.product_id = store_products.id);
SELECT 1;
