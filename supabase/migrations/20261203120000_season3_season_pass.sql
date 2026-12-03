-- Season 3 Season Pass (owner 2026-12-03): a cash product, once per account per season, that grants every Season Road
-- item of its season at once; free players still earn them by Road level. Road items stay unsold one by one (acquire
-- 'earn'): the pass is the only way to buy them. A chest row marked "pass": no contents, coins or pick of its own; the
-- quote lists the season's Road items (metadata.earn.source 'road') the buyer doesn't hold yet.
-- PLACEHOLDER PRICE: the quote reads SEASON_PASS_PRICE_CENTS / SEASON_PASS_REDUCED_PRICE_CENTS (backend config, default
-- $7.99 / $4.49, the Season Set's numbers) until the owner sets one; price_cents and reducedPriceCents here mirror them.
-- Seeded INACTIVE (own file: only store_products rows). Activate with the rest of the Season 3 cash catalogue:
--   UPDATE public.store_products SET is_active = true WHERE slug = 's3_season_pass';
-- Rollback: supabase/rollback/20261203120000_season3_season_pass_rollback.sql
DO $$
DECLARE
  drift text;
BEGIN
  INSERT INTO public.store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
  VALUES (
    's3_season_pass', 'chest',
    '{"en":"Season Pass","de":"Saisonpass","el":"Πάσο σεζόν","es":"Pase de temporada","fr":"Pass de saison","ka":"სეზონის საშვი","pt":"Passe de temporada","ru":"Сезонный пропуск","tr":"Sezon Kartı"}',
    '{"en":"Every Season Road reward of Season 3, now"}', 799, 'usd',
    '{"season":3,"chestId":"season_pass","coins":0,"limit":"season","contents":[],"reducedPriceCents":449,"pass":true}',
    false, 1102)
  ON CONFLICT (slug) DO NOTHING;

  SELECT string_agg(slug, ', ') INTO drift FROM public.store_products
  WHERE slug = 's3_season_pass'
    AND NOT (type = 'chest' AND currency = 'usd' AND metadata @> '{"season":3,"chestId":"season_pass","limit":"season","pass":true}');
  IF drift IS NOT NULL THEN
    RAISE EXCEPTION 'store_products row s3_season_pass exists with a different product: %', drift;
  END IF;
END $$;
