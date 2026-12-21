-- Season 3 store frames (docs/season3/IDENTITY-AND-COLLECTION.md §3.1, /dev/flair round 3): style frames sold for
-- coins as profile cosmetics (store_products type 'cosmetic', metadata.game 'profile', slot 'frame', itemId = the
-- avatar_customization frame id the web draws). Style only: never a stamp. Titles are earned only, so there is no
-- title product (owner, 2026-11-30). Prices are the ECONOMY-V2 ladder: Starter 600 · Common 1,500 · Rare 3,000 ·
-- Epic 5,000. Names are neutral English product names; the web catalogue translates them.
--
-- Seeded INACTIVE. Activation is an exact slug list (never a type-wide UPDATE), once this backend is on every replica:
--   UPDATE public.store_products SET is_active = true WHERE slug IN (<the release list>) AND metadata @> '{"game":"profile","slot":"frame"}';
-- The club-colour frames (profile_frame_club_*) stay off until the web has two-colour club data.
-- The backend additionally hides them unless SEASON3_ITEMS_ENABLED=true.
--
-- A slug that already exists is kept only if it is the same product; any other row under one of these slugs fails.
-- Rollback: supabase/rollback/20261201100010_profile_frames_products_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  drift text;
BEGIN
  CREATE TEMP TABLE profile_frame_products (slug text, name jsonb, price_cents integer, metadata jsonb, sort_order integer)
    ON COMMIT DROP;
  INSERT INTO profile_frame_products VALUES
      ('profile_frame_chalk', '{"en":"Chalk Lines"}', 600, '{"game":"profile","slot":"frame","itemId":"frame_chalk","rarity":"starter"}', 3201),
      ('profile_frame_kickabout', '{"en":"Kickabout"}', 600, '{"game":"profile","slot":"frame","itemId":"frame_kickabout","rarity":"starter"}', 3202),
      ('profile_frame_turkey', '{"en":"Daegu 2002"}', 3000, '{"game":"profile","slot":"frame","itemId":"frame_turkey","rarity":"rare"}', 3211),
      ('profile_frame_greece', '{"en":"Pirate Ship"}', 3000, '{"game":"profile","slot":"frame","itemId":"frame_greece","rarity":"rare"}', 3212),
      ('profile_frame_spain', '{"en":"Azulejo"}', 3000, '{"game":"profile","slot":"frame","itemId":"frame_spain","rarity":"rare"}', 3214),
      ('profile_frame_england', '{"en":"Floodlit Terraces"}', 3000, '{"game":"profile","slot":"frame","itemId":"frame_england","rarity":"rare"}', 3215),
      ('profile_frame_france', '{"en":"Saint-Denis ''98"}', 3000, '{"game":"profile","slot":"frame","itemId":"frame_france","rarity":"rare"}', 3216),
      ('profile_frame_world', '{"en":"Montevideo 1930"}', 3000, '{"game":"profile","slot":"frame","itemId":"frame_world","rarity":"rare"}', 3217),
      ('profile_frame_georgia', '{"en":"Düsseldorf ''81"}', 5000, '{"game":"profile","slot":"frame","itemId":"frame_georgia","rarity":"epic"}', 3221),
      ('profile_frame_brazil', '{"en":"Copacabana"}', 5000, '{"game":"profile","slot":"frame","itemId":"frame_brazil","rarity":"epic"}', 3222),
      ('profile_frame_argentina', '{"en":"Sol de Mayo"}', 5000, '{"game":"profile","slot":"frame","itemId":"frame_argentina","rarity":"epic"}', 3223),
      ('profile_frame_mexico', '{"en":"Azteca Fiesta"}', 5000, '{"game":"profile","slot":"frame","itemId":"frame_mexico","rarity":"epic"}', 3224),
      ('profile_frame_club_stripes', '{"en":"Club Stripes"}', 1500, '{"game":"profile","slot":"frame","itemId":"frame_club_stripes","rarity":"common"}', 3231),
      ('profile_frame_club_hoops', '{"en":"Club Hoops"}', 1500, '{"game":"profile","slot":"frame","itemId":"frame_club_hoops","rarity":"common"}', 3232),
      ('profile_frame_club_halves', '{"en":"Club Halves"}', 1500, '{"game":"profile","slot":"frame","itemId":"frame_club_halves","rarity":"common"}', 3233);

  INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
  SELECT slug, 'cosmetic', name, '{"en":"Frame for your player card"}'::jsonb, price_cents, 'coins', metadata, false, sort_order
  FROM profile_frame_products
  ON CONFLICT (slug) DO NOTHING;

  SELECT string_agg(e.slug, ', ' ORDER BY e.slug) INTO drift
  FROM profile_frame_products e
  JOIN public.store_products p ON p.slug = e.slug
  WHERE p.type <> 'cosmetic' OR p.price_cents <> e.price_cents OR p.currency <> 'coins' OR NOT (p.metadata @> e.metadata AND e.metadata @> p.metadata);
  IF drift IS NOT NULL THEN
    RAISE EXCEPTION 'store_products rows already exist under these slugs with a different product: %', drift;
  END IF;
END $$;
