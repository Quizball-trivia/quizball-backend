-- Season 3 Quiz Match: ball skins for the remaining famous tournament balls, plus the Vintage Classics bundle
-- (docs/season3/research/BALL-SKINS.md). Additive, same rows' shape as 20261127200020_zone_match_items_tables.sql.
-- Seeded INACTIVE like the rest of the catalogue; activate together with it (the UPDATE in
-- 20261127200000_zone_match_items.sql covers these rows). Names are a pattern word and a year: no maker, ball trade
-- name or tournament mark. The bundle's price_cents is its full-set price at 25 % off (16,500 -> 12,375); the charge
-- is computed at purchase from the children not owned yet.
--
-- A slug that already exists is kept as it is (its is_active too) only if it is the same product (type, catalogue
-- metadata, price); any other row under one of these slugs fails the migration instead of being silently adopted.
--
-- Rollback: supabase/rollback/20261128110000_zone_match_famous_balls_rollback.sql
DO $$
DECLARE
  drift text;
BEGIN
  CREATE TEMP TABLE zm_famous_balls (slug text, type text, name jsonb, description jsonb, price_cents integer, metadata jsonb, sort_order integer)
    ON COMMIT DROP;
  INSERT INTO zm_famous_balls VALUES
      ('zm_ball_white74', 'cosmetic', '{"en":"All White ''74"}', '{"en":"Ball skin for Quiz Match"}', 1500, '{"game":"zone_match","slot":"ball","itemId":"white74","rarity":"common"}', 2314),
      ('zm_ball_lions90', 'cosmetic', '{"en":"Medallions ''90"}', '{"en":"Ball skin for Quiz Match"}', 3000, '{"game":"zone_match","slot":"ball","itemId":"lions90","rarity":"rare"}', 2315),
      ('zm_ball_flow26', 'cosmetic', '{"en":"Flow ''26"}', '{"en":"Ball skin for Quiz Match"}', 3000, '{"game":"zone_match","slot":"ball","itemId":"flow26","rarity":"rare"}', 2316),
      ('zm_ball_zigzag54', 'cosmetic', '{"en":"Zigzag ''54"}', '{"en":"Ball skin for Quiz Match"}', 5000, '{"game":"zone_match","slot":"ball","itemId":"zigzag54","rarity":"epic"}', 2317),
      ('zm_ball_amber66', 'cosmetic', '{"en":"Amber Panels ''66"}', '{"en":"Ball skin for Quiz Match"}', 5000, '{"game":"zone_match","slot":"ball","itemId":"amber66","rarity":"epic"}', 2318),
      ('zm_ball_goldribbons14', 'cosmetic', '{"en":"Gold Pinwheel ''14"}', '{"en":"Ball skin for Quiz Match"}', 5000, '{"game":"zone_match","slot":"ball","itemId":"goldribbons14","rarity":"epic"}', 2319),
      ('zm_ball_redpixels18', 'cosmetic', '{"en":"Red Pixels ''18"}', '{"en":"Ball skin for Quiz Match"}', 5000, '{"game":"zone_match","slot":"ball","itemId":"redpixels18","rarity":"epic"}', 2320),
      ('zm_ball_goldfinal10', 'cosmetic', '{"en":"Gold Stripes ''10"}', '{"en":"Ball skin for Quiz Match"}', 8000, '{"game":"zone_match","slot":"ball","itemId":"goldfinal10","rarity":"legendary"}', 2321),
      ('zm_ball_goldwaves22', 'cosmetic', '{"en":"Gold Waves ''22"}', '{"en":"Ball skin for Quiz Match"}', 8000, '{"game":"zone_match","slot":"ball","itemId":"goldwaves22","rarity":"legendary"}', 2322),
      ('zm_ball_goldflow26', 'cosmetic', '{"en":"Gold Flow ''26"}', '{"en":"Ball skin for Quiz Match"}', 8000, '{"game":"zone_match","slot":"ball","itemId":"goldflow26","rarity":"legendary"}', 2323),
      ('zm_bundle_vintage_classics', 'cosmetic_bundle', '{"en":"Vintage Classics"}', '{"en":"4 items, 25% off the ones you don''t own yet"}', 12375, '{"game":"zone_match","bundleId":"vintageClassics","slot":"ball","items":["zm_ball_leather","zm_ball_zigzag54","zm_ball_amber66","zm_ball_white74"],"discountPercent":25}', 2502);

  INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
  SELECT slug, type, name, description, price_cents, 'coins', metadata, false, sort_order FROM zm_famous_balls
  ON CONFLICT (slug) DO NOTHING;

  SELECT string_agg(e.slug, ', ' ORDER BY e.slug) INTO drift
  FROM zm_famous_balls e
  JOIN public.store_products p ON p.slug = e.slug
  WHERE p.type <> e.type OR p.price_cents <> e.price_cents OR p.currency <> 'coins' OR NOT (p.metadata @> e.metadata AND e.metadata @> p.metadata);
  IF drift IS NOT NULL THEN
    RAISE EXCEPTION 'store_products rows already exist under these slugs with a different product: %', drift;
  END IF;
END $$;
