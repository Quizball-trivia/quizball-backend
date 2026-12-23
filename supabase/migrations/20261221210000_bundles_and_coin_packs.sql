-- Cash offers (owner 2026-12-21): what money buys is sized to what things cost. Every jersey is 10,000 coins, an Epic
-- animation or celebration 5,000, a showpiece 25,000.
--
-- Coin packs: a pack buys something whole.
--   $4.99  (reduced $2.99):   8,500 -> 10,000  (one jersey)
--   $9.99  (reduced $5.99):  18,000 -> 22,000  (two jerseys and a Common item)
--   $19.99 (reduced $11.99): 38,000 -> 50,000  (five jerseys, or two showpieces)
--   The slugs are ids and keep their old numbers (s3_coins_8500 now holds 10,000): purchases, the web's tags and the
--   store mappings are keyed by them. The names say the new amounts.
--
-- Bundles: each holds one card animation, one celebration and one jersey, and enough coins to buy the jersey or
-- animation the buyer actually wants.
--   Starter Kit, once per account: $1.99 -> $2.99 (reduced $0.99 -> $1.49), 5,000 -> 10,000 coins (one jersey of
--     choice). A Rare ball picked from three (3,000), Kickabout frame (600),
--     + Keepy-Ups card animation (1,500), Aeroplane celebration (1,500), Street Football jersey (10,000).
--     Worth 26,600 coins against the 10,000 of the $4.99 pack.
--   Season Set, once per season: $7.99 -> $9.99 (reduced $4.49 -> $5.99), 3,000 -> 15,000 coins (a jersey of choice
--     and an Epic animation or celebration). Season 3 Ball (8,000, sold nowhere else), To the Sky celebration (5,000),
--     + Finger Spin card animation (5,000), Gold Champion jersey (10,000).
--     Worth 43,000 coins against the 22,000 of the $9.99 pack.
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

  UPDATE public.store_products
  SET metadata = metadata || '{"coins":10000}'::jsonb,
      name = name || '{"ar":"10,000 عملة","de":"10.000 Münzen","el":"10.000 νομίσματα","en":"10,000 Coins","es":"10.000 monedas","fr":"10 000 pièces","id":"10,000 Koin","it":"10.000 monete","ka":"10 000 მონეტა","pt":"10.000 moedas","ru":"10 000 монет","tr":"10.000 jeton"}'::jsonb,
      description = description || '{"ar":"10,000 قطعة نقدية","en":"10,000 coins","id":"10.000 koin","it":"10.000 monete"}'::jsonb
  WHERE slug = 's3_coins_8500' AND type = 'coin_pack';

  UPDATE public.store_products
  SET metadata = metadata || '{"coins":22000}'::jsonb,
      name = name || '{"ar":"22,000 قطعة نقدية","de":"22.000 Münzen","el":"22.000 νομίσματα","en":"22,000 Coins","es":"22.000 monedas","fr":"22 000 pièces","id":"22,000 Koin","it":"22.000 monete","ka":"22 000 მონეტა","pt":"22.000 moedas","ru":"22 000 монет","tr":"22.000 jeton"}'::jsonb,
      description = description || '{"ar":"22,000 قطعة نقدية","en":"22,000 coins","id":"22.000 koin","it":"22.000 monete"}'::jsonb
  WHERE slug = 's3_coins_18000' AND type = 'coin_pack';

  UPDATE public.store_products
  SET metadata = metadata || '{"coins":50000}'::jsonb,
      name = name || '{"ar":"50,000 عملة","de":"50.000 Münzen","el":"50.000 νομίσματα","en":"50,000 Coins","es":"50.000 monedas","fr":"50 000 pièces","id":"50,000 Koin","it":"50.000 monete","ka":"50 000 მონეტა","pt":"50.000 moedas","ru":"50 000 монет","tr":"50.000 jeton"}'::jsonb,
      description = description || '{"ar":"50,000 قطعة نقدية","en":"50,000 coins","id":"50.000 koin","it":"50.000 monete"}'::jsonb
  WHERE slug = 's3_coins_38000' AND type = 'coin_pack';
END $$;
