-- Takes the Star Packs off sale. The rows stay: a buyer's items and receipts point at them.
UPDATE public.store_products SET is_active = false WHERE type = 'chest' AND metadata->>'starPack' = 'true';
