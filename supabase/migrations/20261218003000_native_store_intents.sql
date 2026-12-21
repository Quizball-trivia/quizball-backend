-- Tokens, private keys and store receipts never enter this table. A verified
-- transaction is bound to its original checkout and can grant at most once.
CREATE TABLE public.native_store_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  sandbox boolean NOT NULL,
  platform text NOT NULL CHECK (platform IN ('ios','android')),
  sku text NOT NULL,
  slug text NOT NULL,
  product_id uuid REFERENCES public.store_products(id),
  quote jsonb,
  reference text,
  purchase_id uuid UNIQUE REFERENCES public.store_purchases(id),
  paid_until timestamptz,
  renewing boolean,
  billing_hold boolean NOT NULL DEFAULT false,
  checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sandbox, platform, reference),
  CHECK ((slug IN ('premium_month','premium_year') AND product_id IS NULL AND quote IS NULL)
      OR (slug NOT IN ('premium_month','premium_year') AND product_id IS NOT NULL AND quote IS NOT NULL))
);
CREATE INDEX native_store_intents_owner ON public.native_store_intents(user_id, sandbox, paid_until DESC);
ALTER TABLE public.native_store_intents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.native_store_intents FROM PUBLIC, anon, authenticated;
