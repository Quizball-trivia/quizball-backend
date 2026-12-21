-- Season 3 Quiz Match: more famous balls (12-01, owner: "make every famous ball like this, and find new ones too"):
-- Euro 2000–2024, USA '94, two Champions League final star balls, a 1930s lace-up and the winter Snow Orange. Same row
-- shape and guard as 20261128110000_zone_match_famous_balls.sql; seeded INACTIVE, activate with the rest of the ball
-- catalogue. Names are a pattern word and a year: no maker, ball trade name or tournament mark. Prices on the ladder
-- (docs/season3/ITEM-RARITY-AND-EARNING.md): Common 1,500 · Rare 3,000 · Epic 5,000 · Legendary 8,000; acquire 'buy'
-- as 20261202100010_item_rarity_catalogue.sql gives every coin item (it runs first and doesn't see these rows).
--
-- A slug that already exists is kept as it is only if it is the same product (type, catalogue metadata, price); any
-- other row under one of these slugs fails the migration instead of being silently adopted.
--
-- Rollback: supabase/rollback/20261202130000_zone_match_more_famous_balls_rollback.sql
DO $$
DECLARE
  drift text;
BEGIN
  CREATE TEMP TABLE zm_more_balls (slug text, type text, name jsonb, description jsonb, price_cents integer, metadata jsonb, sort_order integer)
    ON COMMIT DROP;
  INSERT INTO zm_more_balls VALUES
      ('zm_ball_streaks16', 'cosmetic', '{"en":"Streaks ''16"}', '{"en":"Ball skin for Quiz Match"}', 1500, '{"game":"zone_match","slot":"ball","itemId":"streaks16","rarity":"common","acquire":"buy"}', 2324),
      ('zm_ball_silverstream00', 'cosmetic', '{"en":"Silver Triads ''00"}', '{"en":"Ball skin for Quiz Match"}', 1500, '{"game":"zone_match","slot":"ball","itemId":"silverstream00","rarity":"common","acquire":"buy"}', 2325),
      ('zm_ball_snoworange', 'cosmetic', '{"en":"Snow Orange"}', '{"en":"Ball skin for Quiz Match"}', 3000, '{"game":"zone_match","slot":"ball","itemId":"snoworange","rarity":"rare","acquire":"buy"}', 2326),
      ('zm_ball_orbits94', 'cosmetic', '{"en":"Orbits ''94"}', '{"en":"Ball skin for Quiz Match"}', 3000, '{"game":"zone_match","slot":"ball","itemId":"orbits94","rarity":"rare","acquire":"buy"}', 2327),
      ('zm_ball_silversweep04', 'cosmetic', '{"en":"Silver Sweep ''04"}', '{"en":"Ball skin for Quiz Match"}', 3000, '{"game":"zone_match","slot":"ball","itemId":"silversweep04","rarity":"rare","acquire":"buy"}', 2328),
      ('zm_ball_dots08', 'cosmetic', '{"en":"Dots ''08"}', '{"en":"Ball skin for Quiz Match"}', 3000, '{"game":"zone_match","slot":"ball","itemId":"dots08","rarity":"rare","acquire":"buy"}', 2329),
      ('zm_ball_brushstrokes12', 'cosmetic', '{"en":"Brushstrokes ''12"}', '{"en":"Ball skin for Quiz Match"}', 3000, '{"game":"zone_match","slot":"ball","itemId":"brushstrokes12","rarity":"rare","acquire":"buy"}', 2330),
      ('zm_ball_lines20', 'cosmetic', '{"en":"Lines ''20"}', '{"en":"Ball skin for Quiz Match"}', 3000, '{"game":"zone_match","slot":"ball","itemId":"lines20","rarity":"rare","acquire":"buy"}', 2331),
      ('zm_ball_wings24', 'cosmetic', '{"en":"Wings ''24"}', '{"en":"Ball skin for Quiz Match"}', 3000, '{"game":"zone_match","slot":"ball","itemId":"wings24","rarity":"rare","acquire":"buy"}', 2332),
      ('zm_ball_redstars08', 'cosmetic', '{"en":"Red Stars ''08"}', '{"en":"Ball skin for Quiz Match"}', 5000, '{"game":"zone_match","slot":"ball","itemId":"redstars08","rarity":"epic","acquire":"buy"}', 2333),
      ('zm_ball_laceup30', 'cosmetic', '{"en":"Lace-Up ''30"}', '{"en":"Ball skin for Quiz Match"}', 5000, '{"game":"zone_match","slot":"ball","itemId":"laceup30","rarity":"epic","acquire":"buy"}', 2334),
      ('zm_ball_silverstars11', 'cosmetic', '{"en":"Silver Stars ''11"}', '{"en":"Ball skin for Quiz Match"}', 8000, '{"game":"zone_match","slot":"ball","itemId":"silverstars11","rarity":"legendary","acquire":"buy"}', 2335);

  INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
  SELECT slug, type, name, description, price_cents, 'coins', metadata, false, sort_order FROM zm_more_balls
  ON CONFLICT (slug) DO NOTHING;

  SELECT string_agg(e.slug, ', ' ORDER BY e.slug) INTO drift
  FROM zm_more_balls e
  JOIN public.store_products p ON p.slug = e.slug
  WHERE p.type <> e.type OR p.price_cents <> e.price_cents OR p.currency <> 'coins' OR NOT (p.metadata @> e.metadata AND e.metadata @> p.metadata);
  IF drift IS NOT NULL THEN
    RAISE EXCEPTION 'store_products rows already exist under these slugs with a different product: %', drift;
  END IF;
END $$;
