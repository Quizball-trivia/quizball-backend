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

-- The coin packs back to 8,500 / 18,000 / 38,000, with their names.
UPDATE public.store_products
SET metadata = metadata || '{"coins":8500}'::jsonb,
    name = name || '{"ar":"8,500 عملة","de":"8.500 Münzen","el":"8.500 νομίσματα","en":"8,500 Coins","es":"8500 monedas","fr":"8 500 pièces","id":"8,500 Koin","it":"8.500 monete","ka":"8500 მონეტა","pt":"8.500 moedas","ru":"8 500 монет","tr":"8.500 jeton"}'::jsonb,
    description = description || '{"ar":"8,500 قطعة نقدية","en":"8,500 coins","id":"8.500 koin","it":"8.500 monete"}'::jsonb
WHERE slug = 's3_coins_8500' AND type = 'coin_pack';

UPDATE public.store_products
SET metadata = metadata || '{"coins":18000}'::jsonb,
    name = name || '{"ar":"18,000 قطعة نقدية","de":"18.000 Münzen","el":"18.000 νομίσματα","en":"18,000 Coins","es":"18.000 monedas","fr":"18 000 pièces","id":"18,000 Koin","it":"18.000 monete","ka":"18 000 მონეტა","pt":"18.000 moedas","ru":"18 000 монет","tr":"18.000 jeton"}'::jsonb,
    description = description || '{"ar":"18,000 قطعة نقدية","en":"18,000 coins","id":"18.000 koin","it":"18.000 monete"}'::jsonb
WHERE slug = 's3_coins_18000' AND type = 'coin_pack';

UPDATE public.store_products
SET metadata = metadata || '{"coins":38000}'::jsonb,
    name = name || '{"ar":"38,000 عملة","de":"38.000 Münzen","el":"38.000 νομίσματα","en":"38,000 Coins","es":"38.000 monedas","fr":"38 000 pièces","id":"38,000 Koin","it":"38.000 monete","ka":"38 000 მონეტა","pt":"38.000 moedas","ru":"38 000 монет","tr":"38.000 jeton"}'::jsonb,
    description = description || '{"ar":"38,000 قطعة نقدية","en":"38,000 coins","id":"38,000 koin","it":"38.000 monete"}'::jsonb
WHERE slug = 's3_coins_38000' AND type = 'coin_pack';
