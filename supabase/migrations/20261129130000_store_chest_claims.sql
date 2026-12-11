-- Once-only real-money bundles (owner 2026-12-01: the Starter Kit once per account, the Season Set once per season).
-- One row per account and claim key (the chest id; `<chestId>_s<season>` for a once-per-season bundle): 'reserved' by
-- the one open checkout (a newer checkout first expires the older Stripe session), 'granted' once paid. A refund or
-- dispute never deletes a granted row: a refunded Starter Kit still counts as claimed. Which bundles are limited:
-- store_products.metadata.limit (20261129120050).
--
-- Rollback: supabase/rollback/20261129130000_store_chest_claims_rollback.sql
CREATE TABLE IF NOT EXISTS public.store_chest_claims (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  chest_id text NOT NULL CHECK (chest_id ~ '^[a-z0-9_-]{1,64}$'),
  purchase_id uuid NOT NULL UNIQUE REFERENCES public.store_purchases(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('reserved', 'granted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, chest_id)
);
ALTER TABLE public.store_chest_claims ENABLE ROW LEVEL SECURITY;
