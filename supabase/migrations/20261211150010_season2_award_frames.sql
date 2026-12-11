-- Season 2 award frames (docs/season3/SEASON2-AWARDS-BUILD-PLAN.md v2): earned, never sold, granted only by the season
-- awards job (scripts/season-awards.ts). The Season 2 frame (5+ days), its animated version (20+ days), the Champion's
-- frame and the Team of the Season frame. Same rules as the season-end frames: type 'avatar', rewardOnly, inactive, a
-- high price so an accidental activation is no giveaway. Not offered in the Collection while not held (no 'acquire').
-- Rollback: supabase/rollback/20261211150010_season2_award_frames_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
SELECT 'avatar_frame_s2_' || t.key, 'avatar', jsonb_build_object('en', t.label),
       '{"en":"Season 2 award"}'::jsonb, 100000, 'coins',
       jsonb_build_object('avatarPartId', 'frame_s2_' || t.key, 'slot', 'frame', 'assetUrl', '/assets/awards/frame_s2_' || t.key || '.png',
                          'rewardOnly', true, 'season', 2),
       false, 960 + t.n
FROM (VALUES
  (1, 'member', 'Season 2 frame'), (2, 'regular', 'Season 2 Regular frame'),
  (3, 'champion', 'Season 2 Champion frame'), (4, 'tots', 'Team of the Season S2 frame')
) AS t(n, key, label)
ON CONFLICT (slug) DO NOTHING;

DO $$
DECLARE
  drift text;
BEGIN
  SELECT string_agg(slug, ', ' ORDER BY slug) INTO drift
  FROM public.store_products
  WHERE slug LIKE 'avatar\_frame\_s2\_%'
    AND (type <> 'avatar' OR is_active OR NOT (metadata @> '{"slot":"frame","rewardOnly":true}'));
  IF drift IS NOT NULL THEN
    RAISE EXCEPTION 'Season 2 frame rows exist with a different product: %', drift;
  END IF;
END $$;
