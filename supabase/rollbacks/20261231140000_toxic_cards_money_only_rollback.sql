-- The Toxic Cards can be bought one by one for coins again (where they are on sale).
UPDATE public.store_products SET metadata = metadata - 'buyVia' WHERE metadata->>'pack' = 'toxic_cards' AND metadata->>'buyVia' = 'toxic_cards';
