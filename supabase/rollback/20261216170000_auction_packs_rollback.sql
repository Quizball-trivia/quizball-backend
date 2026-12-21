-- Rolls back 20261216170000..170030 (Auction packs). Turn AUCTION_PACKS_PAID off and let open checkouts lapse (1 h)
-- first. One statement: the refusal and the drops commit together or not at all, with purchases locked out meanwhile.
DO $$
BEGIN
  SET LOCAL lock_timeout = '5s';
  LOCK TABLE public.store_purchases IN SHARE MODE;
  LOCK TABLE public.store_products IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.store_purchases sp JOIN public.store_products p ON p.id = sp.product_id WHERE p.type = 'auction_pack') THEN
    RAISE EXCEPTION 'Auction packs were sold; refusing to drop them';
  END IF;
  DROP TABLE IF EXISTS public.auction_pack_entitlements;
  DELETE FROM public.store_products WHERE type = 'auction_pack';
  ALTER TABLE public.store_products DROP CONSTRAINT IF EXISTS store_products_type_check;
  ALTER TABLE public.store_products
    ADD CONSTRAINT store_products_type_check
    CHECK (type IN ('coin_pack', 'ticket_pack', 'avatar', 'chance_card', 'helpline', 'helpline_pack', 'cosmetic', 'cosmetic_bundle', 'chest'));
END $$;
