-- Rollback for 20261205120010_season_road_products.sql. Deletes nothing: the Road items stay in the catalogue, inactive
-- (never on sale, and without the Road code nothing grants or lists them), so every inventory row, earn receipt and
-- purchase quote, grant or reversal that names one keeps its product. Re-runnable (a no-op).
UPDATE public.store_products SET is_active = false
WHERE slug IN ('zm_ball_road', 'zm_tifo_road', 'card_anim_road', 'zm_cel_road', 'zm_ball_road_live', 'card_anim_road_gold',
               'zm_cel_road_live', 'zm_tifo_road_live', 'profile_frame_road', 'profile_frame_road_finisher', 'zm_cel_road_finisher')
  AND is_active;
