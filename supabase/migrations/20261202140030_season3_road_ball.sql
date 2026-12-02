-- The Season 3 Ball is no longer both sold and earned (lead decision 12-01, after the Astra rarity and Sol progression
-- reviews: paying must never grant or skip a Road milestone, and a refund must never touch an earned item). Two items:
--   zm_ball_season3       sold, only inside the Season Set (acquire 'buy' + buyVia 'season_set'; never for coins,
--                         never listed alone). Its Road earn path is removed.
--   zm_ball_season3_road  Season Road level 40, earned only (its own design, itemId 'season3-road'). Seeded INACTIVE
--                         like every earn-only row (never on sale, never worn by bots).
-- Own file: only store_products rows. Metadata is read by the Season 3 backend only.
-- Rollback: supabase/rollback/20261202140030_season3_road_ball_rollback.sql
DO $$
DECLARE
  drift text;
BEGIN
  -- Inactive: never listed on its own (the Season Set grants it inactive); an older replica's catalogue never sees it.
  UPDATE public.store_products
  SET metadata = (metadata - 'earn') || '{"acquire":"buy","buyVia":"season_set"}'::jsonb,
      description = '{"en":"Only in the Season Set"}'::jsonb,
      is_active = false
  WHERE slug = 'zm_ball_season3' AND type = 'cosmetic';

  INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
  VALUES (
    'zm_ball_season3_road', 'cosmetic',
    '{"en":"Season Road Ball · S3","de":"Saisonweg-Ball · S3","el":"Μπάλα Δρόμου σεζόν · S3","es":"Balón del Camino de temporada · S3","fr":"Ballon Route de la saison · S3","ka":"სეზონის გზის ბურთი · S3","pt":"Bola da Estrada da temporada · S3","ru":"Мяч Дороги сезона · S3","tr":"Sezon Yolu Topu · S3"}',
    '{"en":"Earned: Season Road level 40 in Season 3"}', 8000, 'coins',
    '{"game":"zone_match","slot":"ball","itemId":"season3-road","rarity":"legendary","acquire":"earn","season":3,"earn":{"source":"road","level":40,"season":3,"store":true}}',
    false, 2604)
  ON CONFLICT (slug) DO NOTHING;

  SELECT string_agg(slug, ', ') INTO drift FROM public.store_products
  WHERE (slug = 'zm_ball_season3_road' AND NOT (type = 'cosmetic' AND metadata @> '{"acquire":"earn","itemId":"season3-road","earn":{"source":"road","level":40}}'))
     OR (slug = 'zm_ball_season3' AND (metadata ? 'earn' OR metadata->>'acquire' <> 'buy'));
  IF drift IS NOT NULL THEN
    RAISE EXCEPTION 'Season 3 ball split drifted: %', drift;
  END IF;
END $$;
