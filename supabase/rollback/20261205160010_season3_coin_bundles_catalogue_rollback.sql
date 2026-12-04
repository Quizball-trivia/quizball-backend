-- Rollback for 20261205160010_season3_coin_bundles_catalogue.sql. Run after the application is rolled back (or with
-- SEASON3_ITEMS_ENABLED off). While any coin bundle was bought this refuses and removes nothing: those purchases, what
-- they granted and their once-only claims (store_chest_claims) must stay readable. With none bought the five rows go.
-- The cash Starter Kit / Season Set rows are NOT re-activated (whether they were on sale before is not known here);
-- to sell them for cash again: UPDATE public.store_products SET is_active = true WHERE slug IN ('s3_starter_kit', 's3_season_set');
-- Re-runnable.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.store_purchases sp JOIN public.store_products p ON p.id = sp.product_id WHERE p.type = 'coin_bundle'
  ) THEN
    RAISE EXCEPTION 'coin bundles have purchases; not removed (take them off sale instead: UPDATE public.store_products SET is_active = false WHERE type = ''coin_bundle'')';
  END IF;
  DELETE FROM public.store_products WHERE type = 'coin_bundle'
    AND slug IN ('s3_bundle_starter_kit', 's3_bundle_season_set', 's3_bundle_matchday_moves', 's3_bundle_terrace_kit', 's3_bundle_golden_night');
END $$;
COMMIT;
