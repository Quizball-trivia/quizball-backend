-- Rollback for 20261205160000_season3_coin_bundle_type.sql. Run after 20261205160010's rollback (which removes the
-- coin bundle rows, and refuses while any was bought). While any 'coin_bundle' row exists this refuses: the CHECK
-- would not hold and those rows carry purchases and once-only claims. Re-runnable.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.store_products WHERE type = 'coin_bundle') THEN
    RAISE EXCEPTION 'store_products still holds coin_bundle rows; run 20261205160010_season3_coin_bundles_catalogue_rollback.sql first';
  END IF;
  ALTER TABLE public.store_products DROP CONSTRAINT IF EXISTS store_products_type_check;
  ALTER TABLE public.store_products ADD CONSTRAINT store_products_type_check
    CHECK (type IN ('coin_pack', 'ticket_pack', 'avatar', 'chance_card', 'helpline', 'helpline_pack', 'cosmetic', 'cosmetic_bundle', 'chest'));
END $$;
COMMIT;
