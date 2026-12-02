-- Back to one receipt per member and item: keeps the earliest receipt of each pair.
DELETE FROM public.item_grant_receipts r
USING public.item_grant_receipts e
WHERE r.user_id = e.user_id AND r.product_id = e.product_id AND (r.granted_at, r.source_ref) > (e.granted_at, e.source_ref);
ALTER TABLE public.item_grant_receipts DROP CONSTRAINT IF EXISTS item_grant_receipts_pkey;
ALTER TABLE public.item_grant_receipts ADD CONSTRAINT item_grant_receipts_pkey PRIMARY KEY (user_id, product_id);
