-- Takes the Fan Kit off sale and puts the Starter Kit and the Season Set back. The new jerseys go off sale too but keep
-- their rows: players may own them, and their inventory and receipts point at the products.
UPDATE public.store_products SET is_active = false WHERE slug = 's3_fan_kit';
UPDATE public.store_products SET is_active = true WHERE slug IN ('s3_starter_kit', 's3_season_set') AND type = 'chest';
UPDATE public.store_products SET is_active = false
WHERE type = 'avatar' AND slug LIKE 'avatar_jersey_%' AND sort_order BETWEEN 700 AND 755;
