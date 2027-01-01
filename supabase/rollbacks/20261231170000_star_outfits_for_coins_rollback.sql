-- The Star Packs are sold for money again ($4.99, reduced $2.99).
UPDATE public.store_products SET metadata = metadata - 'coinPrice' WHERE type = 'chest' AND metadata->>'starPack' = 'true';
