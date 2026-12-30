-- Puts the 30 Star Packs on sale. Run it only when every server of the release before is gone (they drain for up to
-- 30 minutes) and the website that draws the packs is live. Off again: scripts/release/star-packs-off-sale.sql.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
DO $$
DECLARE
  sold int;
BEGIN
  SELECT count(*) INTO sold FROM public.store_products WHERE metadata->>'buyVia' = 'star_packs' AND NOT is_active;
  IF sold <> 224 THEN RAISE EXCEPTION '% Star Pack items, not 224', sold; END IF;
  UPDATE public.store_products SET is_active = true WHERE type = 'chest' AND metadata->>'starPack' = 'true';
  GET DIAGNOSTICS sold = ROW_COUNT;
  IF sold <> 30 THEN RAISE EXCEPTION '% Star Packs, not 30', sold; END IF;
END $$;
COMMIT;
