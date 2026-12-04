-- Season 3 coin bundles (W2, plan §3 W2 + §7): the Starter Kit and the Season Set move from cash to coins (no coins
-- inside any more) and three new bundles join them. Own file: only store_products rows.
--
-- price_cents of a coin_bundle row IS its list price in coins (the one place it lives; the backend reads nothing else).
-- DEFAULT PRICES (plan §6.1), not confirmed by the owner (a price simulation is pending): change them with an UPDATE of
-- price_cents, no code change. The buyer pays floor(list price × value of the lines they don't own / value of every
-- line), the value of a line being that item's own price_cents; an all-owned bundle is not sold, coins are never paid
-- out.
--   s3_bundle_starter_kit     2,000   Kickabout frame + a Rare ball picked from 3       once per account   (3,600)
--   s3_bundle_season_set      9,000   Season 3 Ball + To the Sky                         once per season    (13,000)
--   s3_bundle_matchday_moves  4,500   Samba Steps + Rabona Lift                                             (6,000)
--   s3_bundle_terrace_kit     4,500   Inferno tifo + Floodlit Terraces frame                                (6,000)
--   s3_bundle_golden_night   12,000   Gold Stripes '10 ball + Leap and Spin                                 (16,000)
-- metadata.bundleId names the bundle; for a limited one it is also the store_chest_claims key base, the same as the
-- cash bundle's chestId ('starter_kit'; 'season_set' + '_s3'), so a cash and a coin purchase share one once-only claim.
-- The Season 3 Ball (zm_ball_season3, inactive, buyVia 'season_set') is sold only inside the bundle whose bundleId is
-- 'season_set'. A line that is missing, off sale or earn-only makes the bundle unavailable (it is not listed).
--
-- Cash sales of the Starter Kit and Season Set end here: their chest rows go inactive and stay otherwise untouched
-- (contents, chestId, limit), so a Stripe checkout opened before still fulfils from its saved quote, and its claim
-- still counts. Do not re-activate them while the coin bundles are on sale.
-- The coin bundles are shown and sold only while SEASON3_ITEMS_ENABLED=true; an older backend skips the unknown type.
-- Rollback: supabase/rollback/20261205160010_season3_coin_bundles_catalogue_rollback.sql
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
DO $$
DECLARE
  drift text;
BEGIN
  CREATE TEMP TABLE s3_coin_bundles (slug text, name jsonb, description jsonb, price_cents integer, metadata jsonb, sort_order integer)
    ON COMMIT DROP;
  INSERT INTO s3_coin_bundles VALUES
    ('s3_bundle_starter_kit',
      '{"en":"Starter Kit","de":"Starter-Kit","el":"Πακέτο Εκκίνησης","es":"Kit de Inicio","fr":"Kit de départ","ka":"საწყისი ნაკრები","pt":"Kit Inicial","ru":"Стартовый набор","tr":"Başlangıç Paketi"}',
      '{"en":"A Starter frame and a Rare ball you pick from 3"}', 2000,
      '{"season":3,"bundleId":"starter_kit","limit":"account","contents":["profile_frame_kickabout"],"choice":{"options":["zm_ball_aztec86","zm_ball_tricolour98","zm_ball_waves22"]}}', 1201),
    ('s3_bundle_season_set',
      '{"en":"Season Set","de":"Saison-Set","el":"Σετ Σεζόν","es":"Set de Temporada","fr":"Set de saison","ka":"სეზონის ნაკრები","pt":"Set da Temporada","ru":"Набор сезона","tr":"Sezon Seti"}',
      '{"en":"The Season 3 Ball and an Epic celebration"}', 9000,
      '{"season":3,"bundleId":"season_set","limit":"season","contents":["zm_ball_season3","zm_cel_sky"]}', 1202),
    ('s3_bundle_matchday_moves',
      '{"en":"Matchday Moves","de":"Spieltag-Moves","el":"Κινήσεις Αγωνιστικής","es":"Jugadas de Partido","fr":"Gestes du match","ka":"მატჩის დღის მოძრაობები","pt":"Lances de Jogo","ru":"Финты матча","tr":"Maç Günü Hareketleri"}',
      '{"en":"A goal celebration and a card animation"}', 4500,
      '{"season":3,"bundleId":"matchday_moves","contents":["zm_cel_samba","card_anim_rabona_lift"]}', 1203),
    ('s3_bundle_terrace_kit',
      '{"en":"Terrace Kit","de":"Tribünen-Set","el":"Σετ Κερκίδας","es":"Kit de Grada","fr":"Kit de tribune","ka":"ტრიბუნის ნაკრები","pt":"Kit da Arquibancada","ru":"Набор трибуны","tr":"Tribün Seti"}',
      '{"en":"A tifo and a frame"}', 4500,
      '{"season":3,"bundleId":"terrace_kit","contents":["zm_tifo_inferno","profile_frame_england"]}', 1204),
    ('s3_bundle_golden_night',
      '{"en":"Golden Night","de":"Goldene Nacht","el":"Χρυσή Βραδιά","es":"Noche Dorada","fr":"Nuit dorée","ka":"ოქროს ღამე","pt":"Noite Dourada","ru":"Золотая ночь","tr":"Altın Gece"}',
      '{"en":"A Legendary ball and a Legendary celebration"}', 12000,
      '{"season":3,"bundleId":"golden_night","contents":["zm_ball_goldfinal10","zm_cel_siu"]}', 1205);

  INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
  SELECT slug, 'coin_bundle', name, description, price_cents, 'coins', metadata, true, sort_order FROM s3_coin_bundles
  ON CONFLICT (slug) DO NOTHING;

  -- A row already under one of these slugs is kept only if it is the same bundle (its price may have been changed).
  SELECT string_agg(e.slug, ', ' ORDER BY e.slug) INTO drift
  FROM s3_coin_bundles e
  JOIN public.store_products p ON p.slug = e.slug
  WHERE p.type <> 'coin_bundle' OR p.currency <> 'coins' OR NOT (p.metadata @> e.metadata AND e.metadata @> p.metadata);
  IF drift IS NOT NULL THEN
    RAISE EXCEPTION 'store_products rows already exist under these slugs with a different product: %', drift;
  END IF;

  UPDATE public.store_products SET is_active = false
  WHERE type = 'chest' AND slug IN ('s3_starter_kit', 's3_season_set') AND is_active;
END $$;
