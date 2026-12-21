-- Season 3 Road skins (docs/season3/PROGRESSION-SYSTEM.md §3.5, owner 12-01/12-03): the 11 Road items the catalogue
-- did not have yet (zm_ball_season3_road L40 and profile_stadium_road L45 exist). Same shape as those two: cosmetic,
-- acquire 'earn', earn {source: road, level, season: 3}, seeded INACTIVE for good (never on sale, never worn by bots);
-- earned by Road level, or all at once with the Season Pass, which grants every earn.source 'road' row of its season;
-- these 11 join the pass only while the Road is live (road.definitions.ts ROAD_LAUNCH_SLUGS, season-road.flags.ts).
-- itemId = what the loadout writes accept and the web draws (features/season-road; frames: lowercase + underscores).
-- price_cents is the item's value by rarity band, never a coin price. Names: the web's Road copy.
--
-- A slug that already exists is kept only if it is the same product and inactive; any other row under one of these
-- slugs fails. The rollback deletes nothing (the rows stay inactive and inert).
-- Release: this migration ships only together with the gated backend (ROAD_LAUNCH_SLUGS, season-road.flags.ts); an
-- older backend would add these rows to the Season Pass.
-- Rollback: supabase/rollback/20261205120010_season_road_products_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  drift text;
BEGIN
  CREATE TEMP TABLE season_road_products (slug text, name jsonb, description jsonb, price_cents integer, metadata jsonb, sort_order integer)
    ON COMMIT DROP;
  INSERT INTO season_road_products VALUES
    ('zm_ball_road',
      '{"en":"Floodlight Ball","de":"Flutlicht-Ball","el":"Μπάλα προβολέων","es":"Balón Focos","fr":"Ballon Projecteurs","ka":"პროჟექტორის ბურთი","pt":"Bola Refletores","ru":"Мяч «Прожектор»","tr":"Projektör Topu"}',
      '{"en":"Earned: Season Road level 2 in Season 3"}', 1500,
      '{"game":"zone_match","slot":"ball","itemId":"road-ball","rarity":"common","acquire":"earn","season":3,"earn":{"source":"road","level":2,"season":3,"store":true}}', 2605),
    ('zm_tifo_road',
      '{"en":"Rising Star","de":"Aufsteigender Stern","el":"Ανερχόμενο αστέρι","es":"Estrella Naciente","fr":"Étoile Montante","ka":"ამომავალი ვარსკვლავი","pt":"Estrela Nascente","ru":"Восходящая звезда","tr":"Yükselen Yıldız"}',
      '{"en":"Earned: Season Road level 4 in Season 3"}', 1500,
      '{"game":"zone_match","slot":"tifo","itemId":"road-tifo","rarity":"common","acquire":"earn","season":3,"earn":{"source":"road","level":4,"season":3,"store":true}}', 2415),
    ('card_anim_road',
      '{"en":"Rainbow Header","de":"Regenbogen-Kopfball","el":"Ουράνιο τόξο στο κεφάλι","es":"Arcoíris de cabeza","fr":"Sombrero sur la tête","ka":"ცისარტყელა თავზე","pt":"Lambreta na cabeça","ru":"Радуга на голову","tr":"Kafaya Gökkuşağı"}',
      '{"en":"Earned: Season Road level 8 in Season 3"}', 3000,
      '{"game":"profile","slot":"card_animation","itemId":"road-card-move","rarity":"rare","acquire":"earn","season":3,"earn":{"source":"road","level":8,"season":3,"store":true}}', 3027),
    ('zm_cel_road',
      '{"en":"Floodlight Slide","de":"Flutlicht-Rutscher","el":"Γλίστρημα προβολέων","es":"Deslizada Focos","fr":"Glissade Projecteurs","ka":"პროჟექტორის სრიალი","pt":"Carrinho Refletores","ru":"Подкат под прожекторами","tr":"Projektör Kayışı"}',
      '{"en":"Earned: Season Road level 10 in Season 3"}', 3000,
      '{"game":"zone_match","slot":"celebration","itemId":"road-celebration","rarity":"rare","acquire":"earn","season":3,"earn":{"source":"road","level":10,"season":3,"store":true}}', 2216),
    ('zm_ball_road_live',
      '{"en":"Comet Ball","de":"Kometen-Ball","el":"Μπάλα κομήτης","es":"Balón Cometa","fr":"Ballon Comète","ka":"კომეტის ბურთი","pt":"Bola Cometa","ru":"Мяч «Комета»","tr":"Kuyruklu Yıldız Topu"}',
      '{"en":"Earned: Season Road level 15 in Season 3"}', 5000,
      '{"game":"zone_match","slot":"ball","itemId":"road-ball-live","rarity":"epic","acquire":"earn","season":3,"earn":{"source":"road","level":15,"season":3,"store":true}}', 2606),
    ('card_anim_road_gold',
      '{"en":"Golden Juggle","de":"Goldene Jonglage","el":"Χρυσό τζαγκλ","es":"Toques de oro","fr":"Jongles en or","ka":"ოქროს ჟონგლიორობა","pt":"Embaixadinhas de ouro","ru":"Золотая чеканка","tr":"Altın Sektirme"}',
      '{"en":"Earned: Season Road level 20 in Season 3"}', 5000,
      '{"game":"profile","slot":"card_animation","itemId":"road-card-move-gold","rarity":"epic","acquire":"earn","season":3,"earn":{"source":"road","level":20,"season":3,"store":true}}', 3028),
    ('zm_cel_road_live',
      '{"en":"Sky Scissor","de":"Himmelsschere","el":"Ψαλίδι στον ουρανό","es":"Tijera al Cielo","fr":"Ciseaux Célestes","ka":"ცის მაკრატელი","pt":"Tesoura no Céu","ru":"Ножницы в небе","tr":"Gökyüzü Makası"}',
      '{"en":"Earned: Season Road level 30 in Season 3"}', 8000,
      '{"game":"zone_match","slot":"celebration","itemId":"road-celebration-live","rarity":"legendary","acquire":"earn","season":3,"earn":{"source":"road","level":30,"season":3,"store":true}}', 2217),
    ('zm_tifo_road_live',
      '{"en":"Floodlights On","de":"Flutlicht an","el":"Ανάβουν οι προβολείς","es":"Se Encienden los Focos","fr":"Projecteurs Allumés","ka":"ინთება პროჟექტორები","pt":"Refletores Acesos","ru":"Прожекторы зажглись","tr":"Işıklar Yandı"}',
      '{"en":"Earned: Season Road level 35 in Season 3"}', 8000,
      '{"game":"zone_match","slot":"tifo","itemId":"road-tifo-live","rarity":"legendary","acquire":"earn","season":3,"earn":{"source":"road","level":35,"season":3,"store":true}}', 2416),
    ('profile_frame_road',
      '{"en":"Season Pass Frame","de":"Saisonpass-Rahmen","el":"Κορνίζα Πάσου σεζόν","es":"Marco del Pase de temporada","fr":"Cadre Pass de saison","ka":"სეზონის საშვის ჩარჩო","pt":"Moldura do Passe de temporada","ru":"Рамка Сезонного пропуска","tr":"Sezon Kartı Çerçevesi"}',
      '{"en":"Earned: Season Road level 40 in Season 3"}', 8000,
      '{"game":"profile","slot":"frame","itemId":"frame_road","rarity":"legendary","acquire":"earn","season":3,"earn":{"source":"road","level":40,"season":3,"store":true}}', 3253),
    ('profile_frame_road_finisher',
      '{"en":"Pass Finisher Look","de":"Look „Ziel erreicht“","el":"Εμφάνιση «Ολοκλήρωση πάσου»","es":"Look Pase completado","fr":"Look Pass terminé","ka":"„საშვის დამასრულებლის“ იერი","pt":"Visual Fim do passe","ru":"Образ «Пропуск пройден»","tr":"Kartı Bitiren Görünümü"}',
      '{"en":"Earned: Season Road level 50 in Season 3"}', 25000,
      '{"game":"profile","slot":"frame","itemId":"frame_road_finisher","rarity":"iconic","acquire":"earn","season":3,"earn":{"source":"road","level":50,"season":3,"store":true}}', 3254),
    ('zm_cel_road_finisher',
      '{"en":"Finisher''s Lift","de":"Pokal in die Höhe","el":"Σήκωμα κούπας","es":"Levantar la Copa","fr":"Coupe Brandie","ka":"თასის აწევა","pt":"Taça no Alto","ru":"Кубок над головой","tr":"Kupayı Kaldır"}',
      '{"en":"Earned: Season Road level 50 in Season 3"}', 25000,
      '{"game":"zone_match","slot":"celebration","itemId":"road-finisher-celebration","rarity":"iconic","acquire":"earn","season":3,"earn":{"source":"road","level":50,"season":3,"store":true}}', 2218);

  INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
  SELECT slug, 'cosmetic', name, description, price_cents, 'coins', metadata, false, sort_order FROM season_road_products
  ON CONFLICT (slug) DO NOTHING;

  SELECT string_agg(e.slug, ', ' ORDER BY e.slug) INTO drift
  FROM season_road_products e
  JOIN public.store_products p ON p.slug = e.slug
  WHERE p.type <> 'cosmetic' OR p.price_cents <> e.price_cents OR p.currency <> 'coins' OR p.is_active
     OR NOT (p.metadata @> e.metadata AND e.metadata @> p.metadata);
  IF drift IS NOT NULL THEN
    RAISE EXCEPTION 'store_products rows already exist under these slugs with a different or active product: %', drift;
  END IF;
END $$;
