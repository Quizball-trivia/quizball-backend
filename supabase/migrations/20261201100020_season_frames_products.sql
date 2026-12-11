-- Season-end frames (docs/season3/BADGES-TITLES-FRAMES-BUILD-PLAN.md §2 M3, §3.4): one earned, never-sold frame per
-- tier, granted at a season close together with a `season_tier` badge grant that is its stamp ("S3 · Quiz Match ·
-- Captain"). The art is reused every season; the stamp carries season and game. Same rules as the Weekend League
-- frames: type 'avatar', rewardOnly, inactive, a high price so an accidental activation is no giveaway (the coin
-- purchase also refuses rewardOnly products).
-- Rollback: supabase/rollback/20261201100020_season_frames_products_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
SELECT 'avatar_frame_season_' || t.key, 'avatar', jsonb_build_object('en', t.label || ' season frame'),
       '{"en":"Season-end reward"}'::jsonb, 100000, 'coins',
       jsonb_build_object('avatarPartId', 'frame_season_' || t.key, 'slot', 'frame', 'assetUrl', '/assets/ranks/' || t.key || '_frame.png', 'rewardOnly', true),
       false, 920 + t.n
FROM (VALUES
  (1, 'academy', 'Academy'), (2, 'youth_prospect', 'Youth Prospect'), (3, 'reserve', 'Reserve'), (4, 'bench', 'Bench'),
  (5, 'rotation', 'Rotation'), (6, 'starting11', 'Starting 11'), (7, 'key_player', 'Key Player'), (8, 'captain', 'Captain'),
  (9, 'world_class', 'World-Class'), (10, 'legend', 'Legend'), (11, 'goat', 'GOAT')
) AS t(n, key, label)
ON CONFLICT (slug) DO NOTHING;

DO $$
DECLARE
  drift text;
BEGIN
  SELECT string_agg(slug, ', ' ORDER BY slug) INTO drift
  FROM public.store_products
  WHERE slug LIKE 'avatar\_frame\_season\_%'
    AND (type <> 'avatar' OR is_active OR NOT (metadata @> '{"slot":"frame","rewardOnly":true}'));
  IF drift IS NOT NULL THEN
    RAISE EXCEPTION 'season frame rows exist with a different product: %', drift;
  END IF;
END $$;
