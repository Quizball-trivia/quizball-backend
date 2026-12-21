-- Stop native sales and roll back the readers first. Even unbound intents
-- can represent paid receipts which a device has not yet submitted.
DO $$
BEGIN
  LOCK TABLE public.native_store_intents IN ACCESS EXCLUSIVE MODE NOWAIT;
  IF EXISTS (SELECT 1 FROM public.native_store_intents) THEN
    RAISE EXCEPTION 'Preserve native purchase records and roll back the application only';
  END IF;
  DROP TABLE public.native_store_intents;
END $$;
