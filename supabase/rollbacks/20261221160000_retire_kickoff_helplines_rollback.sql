-- Puts back on sale the helplines and packs 20261221160000 switched off (needs a backend that sells them again).
UPDATE public.store_products p SET is_active = true
FROM public.helpline_removal_2026_12_21_products r
WHERE p.id = r.product_id AND NOT p.is_active;

DROP TABLE IF EXISTS public.helpline_removal_2026_12_21_products;
