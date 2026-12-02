-- Season 3 store, content wave 12-01 (owner: "we should add new unique animations"; frames "new variations, clean and
-- minimalist but cool, more for football fans and from our countries"): 6 goal celebrations, 6 card animations and the
-- 12 Home Kit frames (one recipe: the national shirt as a thin band, its trim, collar and a match pennant; no crest, no
-- lettering; never Russia or Germany). Same row shapes as 20261127200020_zone_match_items_tables.sql (zm_cel_*),
-- 20261128150000_card_animations.sql (card_anim_*) and 20261201100010_profile_frames_products.sql (profile_frame_*);
-- prices on the ladder (docs/season3/ITEM-RARITY-AND-EARNING.md): Common 1,500 · Rare 3,000 · Epic 5,000 ·
-- Legendary 8,000; acquire 'buy' as 20261202100010_item_rarity_catalogue.sql gives every coin item (it runs first and
-- doesn't see these rows). Neutral English product names; the web catalogues translate them.
--
-- Seeded INACTIVE. Activation is this exact slug list, with the web that draws them (season3-web, changelog 4b24):
--   UPDATE public.store_products SET is_active = true WHERE slug IN (<the slugs below>);
-- The backend additionally hides them unless SEASON3_ITEMS_ENABLED=true.
-- Owner 12-02: Corner Flag (zm_cel_cornerflag) is EARN-ONLY, never sold: acquire 'earn', path ranked_wins (100 ranked
-- wins in Season 3, any games, people or computer players; granted by the rank settlement, items.grants), stamped
-- season 3. Its price_cents is a placeholder that never leaves the server (as 20261202100010's earned rows). It stays
-- inactive like every earn-only row: the activation list below is the other 23 slugs.
--
-- A slug that already exists is kept as it is only if it is the same product (type, catalogue metadata, price); any
-- other row under one of these slugs fails the migration instead of being silently adopted.
--
-- Rollback: supabase/rollback/20261202150000_store_content_wave_1201_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DO $$
DECLARE
  drift text;
BEGIN
  CREATE TEMP TABLE store_wave_1201 (slug text, name jsonb, description jsonb, price_cents integer, metadata jsonb, sort_order integer)
    ON COMMIT DROP;
  INSERT INTO store_wave_1201 VALUES
      ('zm_cel_phone', '{"en":"Phone Call"}', '{"en":"Goal celebration for Quiz Match"}', 1500, '{"game":"zone_match","slot":"celebration","itemId":"phone","rarity":"common","acquire":"buy"}', 2210),
      ('zm_cel_robot', '{"en":"The Robot"}', '{"en":"Goal celebration for Quiz Match"}', 1500, '{"game":"zone_match","slot":"celebration","itemId":"robot","rarity":"common","acquire":"buy"}', 2211),
      ('zm_cel_cradle', '{"en":"Cradle Rock"}', '{"en":"Goal celebration for Quiz Match"}', 3000, '{"game":"zone_match","slot":"celebration","itemId":"cradle","rarity":"rare","acquire":"buy"}', 2212),
      ('zm_cel_ear', '{"en":"Cupped Ear"}', '{"en":"Goal celebration for Quiz Match"}', 3000, '{"game":"zone_match","slot":"celebration","itemId":"ear","rarity":"rare","acquire":"buy"}', 2213),
      ('zm_cel_archer', '{"en":"The Archer"}', '{"en":"Goal celebration for Quiz Match"}', 5000, '{"game":"zone_match","slot":"celebration","itemId":"archer","rarity":"epic","acquire":"buy"}', 2214),
      ('zm_cel_cornerflag', '{"en":"Corner Flag","de":"Eckfahne","el":"Σημαιάκι κόρνερ","es":"Banderín de córner","fr":"Drapeau de corner","ka":"კუთხის დროშა","pt":"Bandeirinha de escanteio","ru":"Угловой флажок","tr":"Korner Bayrağı"}', '{"en":"Earned: win 100 ranked matches in Season 3"}', 8000, '{"game":"zone_match","slot":"celebration","itemId":"cornerflag","rarity":"legendary","acquire":"earn","season":3,"earn":{"source":"ranked_wins","wins":100,"season":3,"store":true}}', 2215),
      ('card_anim_knee_juggle', '{"en":"Knee Juggle"}', '{"en":"Card animation for your profile"}', 1500, '{"game":"profile","slot":"card_animation","itemId":"knee-juggle","rarity":"common","acquire":"buy"}', 3021),
      ('card_anim_laces_stall', '{"en":"Laces Stall"}', '{"en":"Card animation for your profile"}', 1500, '{"game":"profile","slot":"card_animation","itemId":"laces-stall","rarity":"common","acquire":"buy"}', 3022),
      ('card_anim_chest_trap', '{"en":"Chest Trap"}', '{"en":"Card animation for your profile"}', 3000, '{"game":"profile","slot":"card_animation","itemId":"chest-trap","rarity":"rare","acquire":"buy"}', 3023),
      ('card_anim_rabona_lift', '{"en":"Rabona Lift"}', '{"en":"Card animation for your profile"}', 3000, '{"game":"profile","slot":"card_animation","itemId":"rabona-lift","rarity":"rare","acquire":"buy"}', 3024),
      ('card_anim_shoulder_roll', '{"en":"Shoulder Roll"}', '{"en":"Card animation for your profile"}', 5000, '{"game":"profile","slot":"card_animation","itemId":"shoulder-roll","rarity":"epic","acquire":"buy"}', 3025),
      ('card_anim_scorpion_kick', '{"en":"Scorpion Kick"}', '{"en":"Card animation for your profile"}', 8000, '{"game":"profile","slot":"card_animation","itemId":"scorpion-kick","rarity":"legendary","acquire":"buy"}', 3026),
      ('profile_frame_kit_colombia', '{"en":"Yellow Tide"}', '{"en":"Frame for your player card"}', 1500, '{"game":"profile","slot":"frame","itemId":"frame_kit_colombia","rarity":"common","acquire":"buy"}', 3241),
      ('profile_frame_kit_chile', '{"en":"Andes Star"}', '{"en":"Frame for your player card"}', 1500, '{"game":"profile","slot":"frame","itemId":"frame_kit_chile","rarity":"common","acquire":"buy"}', 3242),
      ('profile_frame_kit_mexico', '{"en":"Tricolour Green"}', '{"en":"Frame for your player card"}', 1500, '{"game":"profile","slot":"frame","itemId":"frame_kit_mexico","rarity":"common","acquire":"buy"}', 3243),
      ('profile_frame_kit_turkey', '{"en":"Crescent Red"}', '{"en":"Frame for your player card"}', 1500, '{"game":"profile","slot":"frame","itemId":"frame_kit_turkey","rarity":"common","acquire":"buy"}', 3244),
      ('profile_frame_kit_peru', '{"en":"The Sash"}', '{"en":"Frame for your player card"}', 3000, '{"game":"profile","slot":"frame","itemId":"frame_kit_peru","rarity":"rare","acquire":"buy"}', 3245),
      ('profile_frame_kit_uruguay', '{"en":"Celeste"}', '{"en":"Frame for your player card"}', 3000, '{"game":"profile","slot":"frame","itemId":"frame_kit_uruguay","rarity":"rare","acquire":"buy"}', 3246),
      ('profile_frame_kit_italy', '{"en":"Savoy Blue"}', '{"en":"Frame for your player card"}', 1500, '{"game":"profile","slot":"frame","itemId":"frame_kit_italy","rarity":"common","acquire":"buy"}', 3247),
      ('profile_frame_kit_portugal', '{"en":"Red & Green"}', '{"en":"Frame for your player card"}', 1500, '{"game":"profile","slot":"frame","itemId":"frame_kit_portugal","rarity":"common","acquire":"buy"}', 3248),
      ('profile_frame_kit_spain', '{"en":"Red & Gold"}', '{"en":"Frame for your player card"}', 1500, '{"game":"profile","slot":"frame","itemId":"frame_kit_spain","rarity":"common","acquire":"buy"}', 3249),
      ('profile_frame_kit_brazil', '{"en":"Canary Yellow"}', '{"en":"Frame for your player card"}', 3000, '{"game":"profile","slot":"frame","itemId":"frame_kit_brazil","rarity":"rare","acquire":"buy"}', 3250),
      ('profile_frame_kit_georgia', '{"en":"Tbilisi White"}', '{"en":"Frame for your player card"}', 5000, '{"game":"profile","slot":"frame","itemId":"frame_kit_georgia","rarity":"epic","acquire":"buy"}', 3251),
      ('profile_frame_kit_argentina', '{"en":"Sky & White"}', '{"en":"Frame for your player card"}', 5000, '{"game":"profile","slot":"frame","itemId":"frame_kit_argentina","rarity":"epic","acquire":"buy"}', 3252);

  INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
  SELECT slug, 'cosmetic', name, description, price_cents, 'coins', metadata, false, sort_order FROM store_wave_1201
  ON CONFLICT (slug) DO NOTHING;

  SELECT string_agg(e.slug, ', ' ORDER BY e.slug) INTO drift
  FROM store_wave_1201 e
  JOIN public.store_products p ON p.slug = e.slug
  WHERE p.type <> 'cosmetic' OR p.price_cents <> e.price_cents OR p.currency <> 'coins' OR NOT (p.metadata @> e.metadata AND e.metadata @> p.metadata);
  IF drift IS NOT NULL THEN
    RAISE EXCEPTION 'store_products rows already exist under these slugs with a different product: %', drift;
  END IF;
END $$;
