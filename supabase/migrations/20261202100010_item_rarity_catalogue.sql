-- Season 3 item rarity + earn-only items, phase 1 (docs/season3/ITEM-RARITY-AND-EARNING.md, owner decisions 2026-12-01).
-- Own file: only store_products rows. Metadata keys added here are read by the Season 3 backend only (the legacy avatar
-- schema strips unknown keys, game items are hidden while SEASON3_ITEMS_ENABLED is off), so nothing changes with it off.
--   rarity   starter · common · rare · epic · legendary · iconic. Sold items: the price band. Earned: the reach band.
--            Body parts (hair, face, glasses, ear, head) stay unrated.
--   acquire  buy (coins) · earn (never sold) · both (earned, or bought through `buyVia` only, never for coins)
--   earn     the path: {source: badge, badge, grade[, season]} · {source: road, level, season} ·
--            {source: season_tier, tier} · {source: event, event, place}; `store: false` = shown in the cabinet and on
--            the Road only, never in the store's Earn row (rank results and events, ITEM-RARITY §3 m4).
-- Earn-only rows are seeded INACTIVE for good (never on sale, never worn by bots). zm_ball_season3 is seeded INACTIVE
-- too: it is sold only through the Season Set (buyVia), which may grant it inactive, and an older replica's catalogue
-- (which fails on any active cosmetic) never sees it during a migration-first deploy.
-- Rollback: supabase/rollback/20261202100010_item_rarity_catalogue_rollback.sql

-- 1. Kit (D3): tier by price band.
UPDATE public.store_products
SET metadata = metadata || jsonb_build_object('rarity', CASE
    WHEN price_cents < 1500 THEN 'starter'
    WHEN price_cents < 3000 THEN 'common'
    WHEN price_cents < 5000 THEN 'rare'
    WHEN price_cents < 8000 THEN 'epic'
    ELSE 'legendary' END)
WHERE type = 'avatar'
  AND metadata->>'slot' IN ('jersey', 'shorts', 'socks', 'boots')
  AND NOT coalesce(metadata @> '{"rewardOnly":true}', false)
  AND NOT metadata ? 'rarity';

-- 2. Everything sold for coins says so.
UPDATE public.store_products
SET metadata = metadata || '{"acquire":"buy"}'::jsonb
WHERE type IN ('cosmetic', 'avatar')
  AND NOT coalesce(metadata @> '{"rewardOnly":true}', false)
  AND NOT metadata ? 'acquire';

-- 3. Earned frames and jerseys that already exist.
UPDATE public.store_products
SET metadata = metadata || jsonb_build_object(
  'acquire', 'earn',
  'rarity', CASE WHEN k.n >= 9 THEN 'legendary' WHEN k.n >= 5 THEN 'epic' ELSE 'rare' END,
  'earn', jsonb_build_object('source', 'season_tier', 'tier', k.tier, 'store', false))
FROM (VALUES ('academy', 1), ('youth_prospect', 2), ('reserve', 3), ('bench', 4), ('rotation', 5), ('starting11', 6),
             ('key_player', 7), ('captain', 8), ('world_class', 9), ('legend', 10), ('goat', 11)) AS k(tier, n)
WHERE store_products.slug = 'avatar_frame_season_' || k.tier AND store_products.metadata @> '{"rewardOnly":true}';

UPDATE public.store_products
SET metadata = metadata || jsonb_build_object(
  'acquire', 'earn', 'rarity', 'legendary',
  'earn', jsonb_build_object('source', 'event', 'event', 'weekend_league', 'place', w.place, 'store', false))
FROM (VALUES ('avatar_frame_wl_champion', 1), ('avatar_frame_wl_runnerup', 2), ('avatar_frame_wl_podium', 3),
             ('avatar_jersey_wl_retro_home', 1), ('avatar_jersey_wl_retro_away', 2), ('avatar_jersey_wl_retro_training', 3)) AS w(slug, place)
WHERE store_products.slug = w.slug AND store_products.metadata @> '{"rewardOnly":true}';

-- 4. Phase 1 earn items (each hangs off an honour that already exists) and the Season 3 Legendary ball for the Season
--    Set. price_cents is the item's value (a Set line, a conversion), never a coin price: none of these is sold for coins.
DO $$
DECLARE
  drift text;
BEGIN
  CREATE TEMP TABLE s3_earn_products (slug text, type text, name jsonb, description jsonb, price_cents integer, metadata jsonb, sort_order integer)
    ON COMMIT DROP;
  INSERT INTO s3_earn_products VALUES
    ('zm_ball_explorer', 'cosmetic',
      '{"en":"Explorer Ball","de":"Entdecker-Ball","el":"Μπάλα Εξερευνητή","es":"Balón Explorador","fr":"Ballon Explorateur","ka":"მკვლევრის ბურთი","pt":"Bola Exploradora","ru":"Мяч исследователя","tr":"Kâşif Topu"}',
      '{"en":"Earned: finish 5 different games"}', 3000,
      '{"game":"zone_match","slot":"ball","itemId":"explorer","rarity":"rare","acquire":"earn","earn":{"source":"badge","badge":"all_rounder","grade":1,"store":true}}', 2601),
    ('zm_ball_perfect', 'cosmetic',
      '{"en":"Perfect Ball","de":"Perfekter Ball","el":"Τέλεια Μπάλα","es":"Balón Perfecto","fr":"Ballon Parfait","ka":"იდეალური ბურთი","pt":"Bola Perfeita","ru":"Идеальный мяч","tr":"Kusursuz Top"}',
      '{"en":"Earned: 25 perfect matches"}', 8000,
      '{"game":"zone_match","slot":"ball","itemId":"perfect","rarity":"legendary","acquire":"earn","earn":{"source":"badge","badge":"perfect_match","grade":3,"store":true}}', 2602),
    ('zm_ball_season3', 'cosmetic',
      '{"en":"Season 3 Ball","de":"Saison-3-Ball","el":"Μπάλα Σεζόν 3","es":"Balón Temporada 3","fr":"Ballon Saison 3","ka":"მე-3 სეზონის ბურთი","pt":"Bola Temporada 3","ru":"Мяч 3-го сезона","tr":"3. Sezon Topu"}',
      '{"en":"Season Set, or Season Road level 40"}', 8000,
      '{"game":"zone_match","slot":"ball","itemId":"season3","rarity":"legendary","acquire":"both","buyVia":"season_set","season":3,"earn":{"source":"road","level":40,"season":3,"store":true}}', 2603),
    ('card_anim_trophy_polish', 'cosmetic',
      '{"en":"Trophy Polish","de":"Pokal polieren","el":"Γυάλισμα τροπαίου","es":"Pulir el trofeo","fr":"Trophée lustré","ka":"თასის გაპრიალება","pt":"Polir o troféu","ru":"Полировка кубка","tr":"Kupa Parlatma"}',
      '{"en":"Earned: 11 different badges"}', 5000,
      '{"game":"profile","slot":"card_animation","itemId":"trophy-polish","rarity":"epic","acquire":"earn","earn":{"source":"badge","badge":"cabinet","grade":1,"store":true}}', 3011),
    ('avatar_socks_matchday', 'avatar',
      '{"en":"Matchday Socks","de":"Spieltag-Stutzen","el":"Κάλτσες αγωνιστικής","es":"Medias de jornada","fr":"Chaussettes de match","ka":"მატჩის დღის გეტრები","pt":"Meiões de rodada","ru":"Гетры матч-дня","tr":"Maç Günü Tozluğu"}',
      '{"en":"Earned: a 7-day Matchday streak"}', 5000,
      '{"avatarPartId":"socks_matchday","slot":"socks","assetUrl":"code:socks_matchday","rewardOnly":true,"rarity":"epic","acquire":"earn","earn":{"source":"badge","badge":"on_fire","grade":1,"store":true}}', 1021),
    ('avatar_socks_ever_present_s3', 'avatar',
      '{"en":"Ever Present Socks · S3","de":"Immer-dabei-Stutzen · S3","el":"Κάλτσες Σταθερή παρουσία · S3","es":"Medias Siempre presente · S3","fr":"Chaussettes Présence assurée · S3","ka":"„ყოველთვის თამაშში“ გეტრები · S3","pt":"Meiões Sempre presente · S3","ru":"Гетры «Всегда в строю» · S3","tr":"Hiç Aksatmaz Tozluğu · S3"}',
      '{"en":"Earned: a Matchday on every day of a month in Season 3"}', 8000,
      '{"avatarPartId":"socks_ever_present_s3","slot":"socks","assetUrl":"code:socks_ever_present_s3","rewardOnly":true,"rarity":"iconic","acquire":"earn","season":3,"earn":{"source":"badge","badge":"ever_present","grade":1,"season":3,"store":true}}', 1022);

  INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
  SELECT slug, type, name, description, price_cents, 'coins', metadata, false, sort_order FROM s3_earn_products
  ON CONFLICT (slug) DO NOTHING;

  SELECT string_agg(e.slug, ', ' ORDER BY e.slug) INTO drift
  FROM s3_earn_products e
  JOIN public.store_products p ON p.slug = e.slug
  WHERE p.type <> e.type OR p.price_cents <> e.price_cents OR NOT (p.metadata @> e.metadata AND e.metadata @> p.metadata);
  IF drift IS NOT NULL THEN
    RAISE EXCEPTION 'store_products rows already exist under these slugs with a different product: %', drift;
  END IF;
END $$;

-- 5. The Season Set's lead item is the new Season 3 Ball (owner 12-01), in place of the Gold Final '06 stand-in.
DO $$
BEGIN
  UPDATE public.store_products
  SET metadata = jsonb_set(metadata, '{contents}', '[{"slug":"zm_ball_season3","quantity":1},{"slug":"zm_cel_sky","quantity":1}]'::jsonb)
  WHERE slug = 's3_season_set' AND type = 'chest'
    AND metadata->'contents' = '[{"slug":"zm_ball_goldfinal06","quantity":1},{"slug":"zm_cel_sky","quantity":1}]'::jsonb;
  IF EXISTS (SELECT 1 FROM public.store_products WHERE slug = 's3_season_set'
             AND NOT metadata->'contents' @> '[{"slug":"zm_ball_season3"}]'::jsonb) THEN
    RAISE EXCEPTION 'Season Set contents drifted: not switched to zm_ball_season3';
  END IF;
END $$;
