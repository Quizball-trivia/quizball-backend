-- Rollback for 20261201100020_season_frames_products.sql. The products are inactive and reward-only; nothing grants them
-- until the season close is built. Only on a rehearsal where none was granted:
-- DELETE FROM public.store_products
--   WHERE slug LIKE 'avatar\_frame\_season\_%' AND type = 'avatar' AND metadata @> '{"rewardOnly":true}'
--     AND NOT EXISTS (SELECT 1 FROM public.user_inventory ui WHERE ui.product_id = store_products.id);
SELECT 1;
