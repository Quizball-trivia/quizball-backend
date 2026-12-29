-- Takes the Fan Kit and the Toxic Cards off sale, and puts the Starter Kit and the Season Set back. What was bought stays, and so do the
-- 56 shirts, which every server can sell. Never put servers from before this release back once a pack has been sold: they
-- cannot play a match with its celebrations, nor refund a Fan Kit. Fix forward, with the packs off sale.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
UPDATE public.store_products SET is_active = false WHERE slug IN ('s3_fan_kit', 's3_toxic_cards') OR metadata->>'pack' = 'toxic_cards';
UPDATE public.store_products SET is_active = true WHERE slug IN ('s3_starter_kit', 's3_season_set') AND type = 'chest';
COMMIT;
