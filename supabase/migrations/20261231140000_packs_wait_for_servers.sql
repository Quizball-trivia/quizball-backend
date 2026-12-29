-- The Fan Kit and the Toxic Cards wait: servers of the release before cannot fulfil their payments or play a match that
-- holds their celebrations, and for up to half an hour after a deploy both run side by side. They go on sale with
-- scripts/release/packs-on-sale.sql once the old ones are gone; until then the Starter Kit and the Season Set stay on sale.
SET LOCAL lock_timeout = '3s';

UPDATE public.store_products SET is_active = false
WHERE slug IN ('s3_fan_kit', 's3_toxic_cards') OR metadata->>'pack' = 'toxic_cards';

UPDATE public.store_products SET is_active = true
WHERE slug IN ('s3_starter_kit', 's3_season_set') AND type = 'chest';
