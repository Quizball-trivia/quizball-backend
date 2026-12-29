-- Puts the Fan Kit and the Toxic Cards on sale, and takes the Starter Kit and the Season Set off.
-- Run it only when every server of the release before is gone (they drain for up to 30 minutes), and the website that shows
-- the packs is live. To take them off sale again: scripts/release/packs-off-sale.sql.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
DO $$
DECLARE
  lines int;
  sold int;
BEGIN
  SELECT jsonb_array_length(metadata->'contents') INTO lines FROM public.store_products WHERE slug = 's3_toxic_cards';
  IF lines IS DISTINCT FROM 21 THEN RAISE EXCEPTION 'The Toxic Cards pack has % items, not 21', lines; END IF;

  UPDATE public.store_products p SET is_active = true
  FROM public.store_products pack, jsonb_array_elements(pack.metadata->'contents') AS line
  WHERE pack.slug = 's3_toxic_cards' AND p.slug = line->>'slug';
  UPDATE public.store_products SET is_active = true WHERE slug IN ('s3_fan_kit', 's3_toxic_cards');
  UPDATE public.store_products SET is_active = false WHERE slug IN ('s3_starter_kit', 's3_season_set');

  SELECT count(*) INTO sold FROM public.store_products WHERE is_active AND (slug IN ('s3_fan_kit', 's3_toxic_cards') OR metadata->>'pack' = 'toxic_cards');
  IF sold <> 23 THEN RAISE EXCEPTION '% products on sale, not 23', sold; END IF;
END $$;
COMMIT;
