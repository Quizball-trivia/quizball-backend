-- Cash bundles (owner 2026-12-21): each holds one card animation, one celebration and one jersey, enough coins to buy
-- the jersey or animation the buyer actually wants, and a price that makes it the obvious buy next to a coin pack of
-- the same money ($1 buys about 1,800 coins in a pack).
--
-- Starter Kit, once per account: $1.99 -> $2.99 (reduced $0.99 -> $1.49), 5,000 -> 10,000 coins (one jersey of choice).
--   A Rare ball picked from three (3,000), Kickabout frame (600),
--   + Keepy-Ups card animation (1,500), Aeroplane celebration (1,500), Street Football jersey (10,000).
--   Worth 26,600 coins.
-- Season Set, once per season: $7.99 -> $9.99 (reduced $4.49 -> $5.99), 3,000 -> 15,000 coins (a jersey of choice
--   and an Epic animation or celebration).
--   Season 3 Ball (8,000, sold nowhere else), To the Sky celebration (5,000),
--   + Finger Spin card animation (5,000), Gold Champion jersey (10,000).
--   Worth 43,000 coins against the 18,000 of the $9.99 coin pack.
--
-- The lines are checked first: a bundle is never left pointing at an item this database does not have.
DO $$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(wanted.slug, ', ') INTO missing
  FROM unnest(ARRAY[
    'profile_frame_kickabout', 'card_anim_keepy_ups', 'zm_cel_aeroplane', 'avatar_jersey_street_football',
    'zm_ball_season3', 'zm_cel_sky', 'card_anim_finger_spin', 'avatar_jersey_gold_champion'
  ]) AS wanted(slug)
  WHERE NOT EXISTS (SELECT 1 FROM public.store_products p WHERE p.slug = wanted.slug);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'Bundle lines missing from the catalogue: %', missing;
  END IF;

  UPDATE public.store_products
  SET price_cents = 299,
      metadata = metadata || jsonb_build_object(
        'reducedPriceCents', 149,
        'coins', 10000,
        'contents', '[
          {"slug":"profile_frame_kickabout","quantity":1},
          {"slug":"card_anim_keepy_ups","quantity":1},
          {"slug":"zm_cel_aeroplane","quantity":1},
          {"slug":"avatar_jersey_street_football","quantity":1}
        ]'::jsonb)
  WHERE slug = 's3_starter_kit' AND type = 'chest';

  UPDATE public.store_products
  SET price_cents = 999,
      metadata = metadata || jsonb_build_object(
        'reducedPriceCents', 599,
        'coins', 15000,
        'contents', '[
          {"slug":"zm_ball_season3","quantity":1},
          {"slug":"zm_cel_sky","quantity":1},
          {"slug":"card_anim_finger_spin","quantity":1},
          {"slug":"avatar_jersey_gold_champion","quantity":1}
        ]'::jsonb)
  WHERE slug = 's3_season_set' AND type = 'chest';
END $$;
