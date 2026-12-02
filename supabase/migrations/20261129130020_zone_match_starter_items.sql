-- Season 3 Starter tier (owner 2026-11-29, ECONOMY-V2-PRICES §5.1): 600 coins, below Common, for Quiz Match balls and
-- tifos. 4 balls in plain classic colourways (the 32-panel pattern, art from zoneMatch3d.balls) and 4 two-colour
-- tifos played in your own colours. No Starter celebration: celebrations are hand-animated, with no parameters to
-- vary. Same row shape as 20261128110000_zone_match_famous_balls.sql; seeded INACTIVE. Activate only these rows (the
-- broad catalogue UPDATE in 20261127200000 would also re-activate items switched off on purpose):
--   UPDATE public.store_products SET is_active = true
--   WHERE type = 'cosmetic' AND metadata @> '{"game":"zone_match","rarity":"starter"}';
--
-- A slug that already exists is kept as it is (its is_active too) only if it is the same product (type, catalogue
-- metadata, price); any other row under one of these slugs fails the migration instead of being silently adopted.
--
-- Rollback: supabase/rollback/20261129130020_zone_match_starter_items_rollback.sql
DO $$
DECLARE
  drift text;
BEGIN
  CREATE TEMP TABLE zm_starter_items (slug text, type text, name jsonb, description jsonb, price_cents integer, metadata jsonb, sort_order integer)
    ON COMMIT DROP;
  INSERT INTO zm_starter_items VALUES
      ('zm_ball_classicred', 'cosmetic', '{"en":"Classic Red"}', '{"en":"Ball skin for Quiz Match"}', 600, '{"game":"zone_match","slot":"ball","itemId":"classicred","rarity":"starter"}', 2290),
      ('zm_ball_classicblue', 'cosmetic', '{"en":"Classic Blue"}', '{"en":"Ball skin for Quiz Match"}', 600, '{"game":"zone_match","slot":"ball","itemId":"classicblue","rarity":"starter"}', 2291),
      ('zm_ball_classicgreen', 'cosmetic', '{"en":"Classic Green"}', '{"en":"Ball skin for Quiz Match"}', 600, '{"game":"zone_match","slot":"ball","itemId":"classicgreen","rarity":"starter"}', 2292),
      ('zm_ball_classicblack', 'cosmetic', '{"en":"Classic Black"}', '{"en":"Ball skin for Quiz Match"}', 600, '{"game":"zone_match","slot":"ball","itemId":"classicblack","rarity":"starter"}', 2293),
      ('zm_tifo_flag_wave', 'cosmetic', '{"en":"Flag Wave"}', '{"en":"Kick-off tifo for Quiz Match"}', 600, '{"game":"zone_match","slot":"tifo","itemId":"flag-wave","rarity":"starter"}', 2390),
      ('zm_tifo_paper_rain', 'cosmetic', '{"en":"Paper Rain"}', '{"en":"Kick-off tifo for Quiz Match"}', 600, '{"game":"zone_match","slot":"tifo","itemId":"paper-rain","rarity":"starter"}', 2391),
      ('zm_tifo_scarf_twirl', 'cosmetic', '{"en":"Scarf Twirl"}', '{"en":"Kick-off tifo for Quiz Match"}', 600, '{"game":"zone_match","slot":"tifo","itemId":"scarf-twirl","rarity":"starter"}', 2392),
      ('zm_tifo_big_clap', 'cosmetic', '{"en":"Big Clap"}', '{"en":"Kick-off tifo for Quiz Match"}', 600, '{"game":"zone_match","slot":"tifo","itemId":"big-clap","rarity":"starter"}', 2393);

  INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
  SELECT slug, type, name, description, price_cents, 'coins', metadata, false, sort_order FROM zm_starter_items
  ON CONFLICT (slug) DO NOTHING;

  SELECT string_agg(e.slug, ', ' ORDER BY e.slug) INTO drift
  FROM zm_starter_items e
  JOIN public.store_products p ON p.slug = e.slug
  WHERE p.type <> e.type OR p.price_cents <> e.price_cents OR p.currency <> 'coins' OR NOT (p.metadata @> e.metadata AND e.metadata @> p.metadata);
  IF drift IS NOT NULL THEN
    RAISE EXCEPTION 'store_products rows already exist under these slugs with a different product: %', drift;
  END IF;
END $$;
