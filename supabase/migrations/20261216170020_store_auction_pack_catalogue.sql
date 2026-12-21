-- Auction packs catalogue (owner 2026-12-16): All-Stars stays free; every other pack $0.99 on its own, all 14 for $4.99,
-- one price everywhere (no reduced tier). Inserted INACTIVE. A pack's product names it by slug (auction_packs.slug,
-- the same on every environment). Store configuration only, no game content.
--
-- Activate only once every backend replica runs this code and AUCTION_PACKS_PAID is meant to go on:
--   UPDATE public.store_products SET is_active = true WHERE type = 'auction_pack';
-- With AUCTION_PACKS_PAID off (or REAL_MONEY_ENABLED off) every pack stays free whatever these rows say.
--
-- Rollback: supabase/rollback/20261216170000_auction_packs_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  drift text;
BEGIN
  CREATE TEMP TABLE auction_pack_products (slug text, name jsonb, price_cents integer, metadata jsonb, sort_order integer) ON COMMIT DROP;
  INSERT INTO auction_pack_products VALUES
    ('auction_pack_champions-league', '{"en":"Champions League pack"}', 99, '{"packSlug":"champions-league"}', 2001),
    ('auction_pack_premier-league', '{"en":"Premier League pack"}', 99, '{"packSlug":"premier-league"}', 2002),
    ('auction_pack_la-liga', '{"en":"La Liga pack"}', 99, '{"packSlug":"la-liga"}', 2003),
    ('auction_pack_serie-a', '{"en":"Serie A pack"}', 99, '{"packSlug":"serie-a"}', 2004),
    ('auction_pack_bundesliga', '{"en":"Bundesliga pack"}', 99, '{"packSlug":"bundesliga"}', 2005),
    ('auction_pack_ligue-1', '{"en":"Ligue 1 pack"}', 99, '{"packSlug":"ligue-1"}', 2006),
    ('auction_pack_world-cup', '{"en":"World Cup pack"}', 99, '{"packSlug":"world-cup"}', 2007),
    ('auction_pack_georgians', '{"en":"Georgians pack"}', 99, '{"packSlug":"georgians"}', 2008),
    ('auction_pack_argentinians', '{"en":"Argentinians pack"}', 99, '{"packSlug":"argentinians"}', 2009),
    ('auction_pack_brazilians', '{"en":"Brazilians pack"}', 99, '{"packSlug":"brazilians"}', 2010),
    ('auction_pack_british', '{"en":"British pack"}', 99, '{"packSlug":"british"}', 2011),
    ('auction_pack_germans', '{"en":"Germans pack"}', 99, '{"packSlug":"germans"}', 2012),
    ('auction_pack_spaniards', '{"en":"Spaniards pack"}', 99, '{"packSlug":"spaniards"}', 2013),
    ('auction_pack_turks', '{"en":"Turks pack"}', 99, '{"packSlug":"turks"}', 2014),
    ('auction_pack_all', '{"en":"Every Auction pack"}', 499,
      '{"packSlugs":["champions-league","premier-league","la-liga","serie-a","bundesliga","ligue-1","world-cup","georgians","argentinians","brazilians","british","germans","spaniards","turks"]}', 2000);

  INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
  SELECT slug, 'auction_pack', name, name, price_cents, 'usd', metadata, false, sort_order FROM auction_pack_products
  ON CONFLICT (slug) DO NOTHING;

  SELECT string_agg(e.slug, ', ' ORDER BY e.slug) INTO drift
  FROM auction_pack_products e
  JOIN public.store_products p ON p.slug = e.slug
  WHERE p.type <> 'auction_pack' OR p.price_cents <> e.price_cents OR p.currency <> 'usd' OR NOT (p.metadata @> e.metadata AND e.metadata @> p.metadata);
  IF drift IS NOT NULL THEN
    RAISE EXCEPTION 'store_products rows already exist under these slugs with a different product: %', drift;
  END IF;
END $$;
