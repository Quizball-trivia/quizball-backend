-- Back to the bundles as they were: Starter Kit $1.99 / $0.99 with 5,000 coins and the frame only, Season Set
-- $7.99 / $4.49 with 3,000 coins, the Season 3 Ball and To the Sky. A purchase already paid keeps what it was granted.
UPDATE public.store_products
SET price_cents = 199,
    metadata = metadata || jsonb_build_object(
      'reducedPriceCents', 99,
      'coins', 5000,
      'contents', '[{"slug":"profile_frame_kickabout","quantity":1}]'::jsonb)
WHERE slug = 's3_starter_kit' AND type = 'chest';

UPDATE public.store_products
SET price_cents = 799,
    metadata = metadata || jsonb_build_object(
      'reducedPriceCents', 449,
      'coins', 3000,
      'contents', '[{"slug":"zm_ball_season3","quantity":1},{"slug":"zm_cel_sky","quantity":1}]'::jsonb)
WHERE slug = 's3_season_set' AND type = 'chest';
