-- Disable live enrollment first. Do not destroy any billing references.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.premium_subscriptions) THEN
    RAISE EXCEPTION 'Preserve live subscription records and roll back the application only';
  END IF;
  DROP TABLE public.premium_subscriptions;
END $$;
