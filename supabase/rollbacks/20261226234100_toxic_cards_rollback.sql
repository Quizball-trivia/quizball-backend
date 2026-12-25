-- Takes the Toxic Cards off sale and ends the Fan Kit's launch price. The rows stay: receipts and inventories point at them.
UPDATE public.store_products SET is_active = false WHERE slug = 's3_toxic_cards' OR metadata->>'pack' = 'toxic_cards';
UPDATE public.store_products SET metadata = metadata - 'launch' WHERE slug = 's3_fan_kit';
