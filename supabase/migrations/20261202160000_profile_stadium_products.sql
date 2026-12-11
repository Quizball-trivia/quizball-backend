-- Season 3 home stadium, a new profile cosmetic slot (docs/season3/ITEM-RARITY-AND-EARNING.md §4.2, owner 12-01/12-02):
-- one store_products row per stadium, type 'cosmetic', metadata.game 'profile', slot 'stadium', itemId = the web's
-- stadium id (season3-web features/stadiums). Free default ("Quizball Park") is not a product. Prices on the ladder:
-- Rare 3,000 · Epic 5,000 · Legendary 8,000 · the season showpiece 25,000.
-- Earn-only (acquire 'earn', shown in the store's Earn row): price_cents is the item's value, never a coin price.
--   rio       Iconic, Top Fan of a month (owner 12-02: never sold).
--   floodlit  Legendary, Mastery Silver (20 Matchday days in one game). The doc's "Silver in 3 games" has no badge
--             of its own and an earn path names one grant, so this is the closest existing path.
--   road      Legendary, Season Road level 45 in Season 3.
--
-- Seeded INACTIVE. Activation is the coin rows only, once this backend is on every replica (an older one skips an
-- unknown slot):
--   UPDATE public.store_products SET is_active = true
--   WHERE slug LIKE 'profile\_stadium\_%' AND metadata @> '{"game":"profile","slot":"stadium","acquire":"buy"}';
-- Earn-only rows stay inactive for good. The backend additionally hides them unless SEASON3_ITEMS_ENABLED=true.
--
-- A slug that already exists is kept only if it is the same product; any other row under one of these slugs fails.
-- Rollback: supabase/rollback/20261202160000_profile_stadium_products_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  drift text;
BEGIN
  CREATE TEMP TABLE profile_stadium_products (slug text, name jsonb, description jsonb, price_cents integer, metadata jsonb, sort_order integer)
    ON COMMIT DROP;
  INSERT INTO profile_stadium_products VALUES
    ('profile_stadium_local',
      '{"en":"Lower-League Stadium","de":"Unterklassen-Stadion","el":"Γήπεδο Κατώτερης Κατηγορίας","es":"Estadio de Liga Modesta","fr":"Stade de Division Inférieure","ka":"ქვედა ლიგის სტადიონი","pt":"Estádio de Divisão Inferior","ru":"Стадион низшей лиги","tr":"Alt Lig Stadı"}',
      '{"en":"Home stadium for your profile"}', 3000,
      '{"game":"profile","slot":"stadium","itemId":"local","rarity":"rare","acquire":"buy"}', 3401),
    ('profile_stadium_tbilisi',
      '{"en":"Tbilisi Mountain Stadium","de":"Tifliser Bergstadion","el":"Ορεινό Στάδιο Τιφλίδας","es":"Estadio de la Montaña de Tiflis","fr":"Stade de la Montagne de Tbilissi","ka":"თბილისის მთის სტადიონი","pt":"Estádio da Montanha de Tbilisi","ru":"Тбилисский горный стадион","tr":"Tiflis Dağ Stadı"}',
      '{"en":"Home stadium for your profile"}', 5000,
      '{"game":"profile","slot":"stadium","itemId":"tbilisi","rarity":"epic","acquire":"buy"}', 3411),
    ('profile_stadium_istanbul',
      '{"en":"Istanbul Cauldron Stadium","de":"Istanbuler Hexenkessel-Stadion","el":"Στάδιο-Καζάνι της Κωνσταντινούπολης","es":"Estadio Caldera de Estambul","fr":"Stade Chaudron d''Istanbul","ka":"სტამბოლის ქვაბის სტადიონი","pt":"Estádio Caldeirão de Istambul","ru":"Стамбульский стадион-котёл","tr":"İstanbul Kazan Stadı"}',
      '{"en":"Home stadium for your profile"}', 5000,
      '{"game":"profile","slot":"stadium","itemId":"istanbul","rarity":"epic","acquire":"buy"}', 3412),
    ('profile_stadium_piraeus',
      '{"en":"Piraeus Harbour Stadium","de":"Piräus-Hafenstadion","el":"Στάδιο του Λιμανιού του Πειραιά","es":"Estadio del Puerto del Pireo","fr":"Stade du Port du Pirée","ka":"პირეოსის ნავსადგურის სტადიონი","pt":"Estádio do Porto do Pireu","ru":"Стадион в гавани Пирея","tr":"Pire Liman Stadı"}',
      '{"en":"Home stadium for your profile"}', 5000,
      '{"game":"profile","slot":"stadium","itemId":"piraeus","rarity":"epic","acquire":"buy"}', 3413),
    ('profile_stadium_buenosaires',
      '{"en":"Buenos Aires Steep Stadium","de":"Steilstadion Buenos Aires","el":"Απότομο Στάδιο του Μπουένος Άιρες","es":"Estadio Empinado de Buenos Aires","fr":"Stade Abrupt de Buenos Aires","ka":"ბუენოს-აირესის ციცაბო სტადიონი","pt":"Estádio Íngreme de Buenos Aires","ru":"Крутой стадион Буэнос-Айреса","tr":"Buenos Aires Dik Stadı"}',
      '{"en":"Home stadium for your profile"}', 5000,
      '{"game":"profile","slot":"stadium","itemId":"buenosaires","rarity":"epic","acquire":"buy"}', 3414),
    ('profile_stadium_mexico',
      '{"en":"Mexico City Volcano Stadium","de":"Vulkanstadion Mexiko-Stadt","el":"Στάδιο του Ηφαιστείου της Πόλης του Μεξικού","es":"Estadio Volcán de Ciudad de México","fr":"Stade du Volcan de Mexico","ka":"მეხიკოს ვულკანის სტადიონი","pt":"Estádio Vulcão da Cidade do México","ru":"Вулканический стадион Мехико","tr":"Meksiko Volkan Stadı"}',
      '{"en":"Home stadium for your profile"}', 5000,
      '{"game":"profile","slot":"stadium","itemId":"mexico","rarity":"epic","acquire":"buy"}', 3415),
    ('profile_stadium_lisbon',
      '{"en":"Lisbon Arches Stadium","de":"Lissaboner Bogenstadion","el":"Στάδιο των Αψίδων της Λισαβόνας","es":"Estadio de los Arcos de Lisboa","fr":"Stade des Arches de Lisbonne","ka":"ლისაბონის თაღების სტადიონი","pt":"Estádio dos Arcos de Lisboa","ru":"Лиссабонский стадион арок","tr":"Lizbon Kemerler Stadı"}',
      '{"en":"Home stadium for your profile"}', 5000,
      '{"game":"profile","slot":"stadium","itemId":"lisbon","rarity":"epic","acquire":"buy"}', 3416),
    ('profile_stadium_milan',
      '{"en":"Milan Towers Stadium","de":"Mailänder Turmstadion","el":"Στάδιο των Πύργων του Μιλάνου","es":"Estadio de las Torres de Milán","fr":"Stade des Tours de Milan","ka":"მილანის კოშკების სტადიონი","pt":"Estádio das Torres de Milão","ru":"Миланский стадион башен","tr":"Milano Kuleler Stadı"}',
      '{"en":"Home stadium for your profile"}', 5000,
      '{"game":"profile","slot":"stadium","itemId":"milan","rarity":"epic","acquire":"buy"}', 3417),
    ('profile_stadium_paris',
      '{"en":"Paris Ribs Stadium","de":"Pariser Rippenstadion","el":"Στάδιο των Νευρώσεων του Παρισιού","es":"Estadio de las Costillas de París","fr":"Stade des Nervures de Paris","ka":"პარიზის წიბოების სტადიონი","pt":"Estádio das Costelas de Paris","ru":"Парижский рёберный стадион","tr":"Paris Kaburgalar Stadı"}',
      '{"en":"Home stadium for your profile"}', 5000,
      '{"game":"profile","slot":"stadium","itemId":"paris","rarity":"epic","acquire":"buy"}', 3418),
    ('profile_stadium_munich',
      '{"en":"Munich Glow Stadium","de":"Münchner Leuchtstadion","el":"Φωτεινό Στάδιο του Μονάχου","es":"Estadio Luminoso de Múnich","fr":"Stade Lumineux de Munich","ka":"მიუნხენის ნათების სტადიონი","pt":"Estádio Luminoso de Munique","ru":"Светящийся стадион Мюнхена","tr":"Münih Işıltı Stadı"}',
      '{"en":"Home stadium for your profile"}', 5000,
      '{"game":"profile","slot":"stadium","itemId":"munich","rarity":"epic","acquire":"buy"}', 3419),
    ('profile_stadium_dortmund',
      '{"en":"Dortmund Pylons Stadium","de":"Dortmunder Pylonen-Stadion","el":"Στάδιο των Πυλώνων του Ντόρτμουντ","es":"Estadio de los Pilones de Dortmund","fr":"Stade des Pylônes de Dortmund","ka":"დორტმუნდის პილონების სტადიონი","pt":"Estádio dos Pilares de Dortmund","ru":"Дортмундский стадион пилонов","tr":"Dortmund Pilonlar Stadı"}',
      '{"en":"Home stadium for your profile"}', 5000,
      '{"game":"profile","slot":"stadium","itemId":"dortmund","rarity":"epic","acquire":"buy"}', 3420),
    ('profile_stadium_marseille',
      '{"en":"Marseille Wave Stadium","de":"Marseiller Wellenstadion","el":"Στάδιο του Κύματος της Μασσαλίας","es":"Estadio de la Ola de Marsella","fr":"Stade de la Vague de Marseille","ka":"მარსელის ტალღის სტადიონი","pt":"Estádio da Onda de Marselha","ru":"Марсельский стадион-волна","tr":"Marsilya Dalga Stadı"}',
      '{"en":"Home stadium for your profile"}', 5000,
      '{"game":"profile","slot":"stadium","itemId":"marseille","rarity":"epic","acquire":"buy"}', 3421),
    ('profile_stadium_madrid',
      '{"en":"Madrid White Stadium","de":"Weißes Stadion Madrid","el":"Λευκό Στάδιο της Μαδρίτης","es":"Estadio Blanco de Madrid","fr":"Stade Blanc de Madrid","ka":"მადრიდის თეთრი სტადიონი","pt":"Estádio Branco de Madri","ru":"Белый стадион Мадрида","tr":"Madrid Beyaz Stadı"}',
      '{"en":"Home stadium for your profile"}', 8000,
      '{"game":"profile","slot":"stadium","itemId":"madrid","rarity":"legendary","acquire":"buy"}', 3431),
    ('profile_stadium_barcelona',
      '{"en":"Barcelona Grand Stadium","de":"Großes Stadion Barcelona","el":"Μεγάλο Στάδιο της Βαρκελώνης","es":"Gran Estadio de Barcelona","fr":"Grand Stade de Barcelone","ka":"ბარსელონას დიდი სტადიონი","pt":"Grande Estádio de Barcelona","ru":"Большой стадион Барселоны","tr":"Barselona Büyük Stadı"}',
      '{"en":"Home stadium for your profile"}', 8000,
      '{"game":"profile","slot":"stadium","itemId":"barcelona","rarity":"legendary","acquire":"buy"}', 3432),
    ('profile_stadium_london',
      '{"en":"London Arch Stadium","de":"Londoner Bogenstadion","el":"Στάδιο της Αψίδας του Λονδίνου","es":"Estadio del Arco de Londres","fr":"Stade de l''Arche de Londres","ka":"ლონდონის თაღის სტადიონი","pt":"Estádio do Arco de Londres","ru":"Лондонский стадион арки","tr":"Londra Kemer Stadı"}',
      '{"en":"Home stadium for your profile"}', 8000,
      '{"game":"profile","slot":"stadium","itemId":"london","rarity":"legendary","acquire":"buy"}', 3433),
    ('profile_stadium_desert',
      '{"en":"Desert Lantern Stadium","de":"Wüstenlaternen-Stadion","el":"Στάδιο του Φαναριού της Ερήμου","es":"Estadio Linterna del Desierto","fr":"Stade Lanterne du Désert","ka":"უდაბნოს ფარნის სტადიონი","pt":"Estádio Lanterna do Deserto","ru":"Стадион «Фонарь пустыни»","tr":"Çöl Feneri Stadı"}',
      '{"en":"Home stadium for your profile: this season''s showpiece"}', 25000,
      '{"game":"profile","slot":"stadium","itemId":"desert","rarity":"legendary","acquire":"buy"}', 3441),
    ('profile_stadium_rio',
      '{"en":"Rio Ring Stadium","de":"Ringstadion Rio","el":"Στάδιο του Δαχτυλιδιού του Ρίο","es":"Estadio Anillo de Río","fr":"Stade Anneau de Rio","ka":"რიოს რგოლის სტადიონი","pt":"Estádio Anel do Rio","ru":"Стадион-кольцо Рио","tr":"Rio Halka Stadı"}',
      '{"en":"Earned: become a Top Fan of a month"}', 8000,
      '{"game":"profile","slot":"stadium","itemId":"rio","rarity":"iconic","acquire":"earn","earn":{"source":"badge","badge":"top_fan","grade":1,"store":true}}', 3451),
    ('profile_stadium_floodlit',
      '{"en":"Floodlit Classic Stadium","de":"Klassisches Flutlichtstadion","el":"Κλασικό Στάδιο με Προβολείς","es":"Estadio Clásico con Focos","fr":"Stade Classique sous les Projecteurs","ka":"კლასიკური პროჟექტორების სტადიონი","pt":"Estádio Clássico de Refletores","ru":"Классический стадион под прожекторами","tr":"Klasik Projektör Stadı"}',
      '{"en":"Earned: Mastery Silver (20 Matchdays in one game)"}', 8000,
      '{"game":"profile","slot":"stadium","itemId":"floodlit","rarity":"legendary","acquire":"earn","earn":{"source":"badge","badge":"mastery","grade":2,"store":true}}', 3452),
    ('profile_stadium_road',
      '{"en":"Season 3 Stadium","de":"Saison-3-Stadion","el":"Στάδιο Σεζόν 3","es":"Estadio Temporada 3","fr":"Stade Saison 3","ka":"მე-3 სეზონის სტადიონი","pt":"Estádio Temporada 3","ru":"Стадион 3-го сезона","tr":"3. Sezon Stadı"}',
      '{"en":"Earned: Season Road level 45 in Season 3"}', 8000,
      '{"game":"profile","slot":"stadium","itemId":"road","rarity":"legendary","acquire":"earn","season":3,"earn":{"source":"road","level":45,"season":3,"store":true}}', 3453);

  INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
  SELECT slug, 'cosmetic', name, description, price_cents, 'coins', metadata, false, sort_order FROM profile_stadium_products
  ON CONFLICT (slug) DO NOTHING;

  SELECT string_agg(e.slug, ', ' ORDER BY e.slug) INTO drift
  FROM profile_stadium_products e
  JOIN public.store_products p ON p.slug = e.slug
  WHERE p.type <> 'cosmetic' OR p.price_cents <> e.price_cents OR p.currency <> 'coins' OR NOT (p.metadata @> e.metadata AND e.metadata @> p.metadata);
  IF drift IS NOT NULL THEN
    RAISE EXCEPTION 'store_products rows already exist under these slugs with a different product: %', drift;
  END IF;
END $$;
