-- Season 3 earn-only items (docs/season3/ITEM-RARITY-AND-EARNING.md §5, owner decisions 2026-12-01). Additive.
-- item_grant_receipts: one row per (member, earned item), written in the same transaction as the honour that granted
--   it (source_ref = 'grant:<badge_grants.id>' …), so an item is never granted twice and its source is known.
-- item_ownership_stats: the owned share of each earned item, recomputed by one replica at a time (items.ownership.ts),
--   never per request.
-- Rollback: supabase/rollback/20261202100000_item_earn_tables_rollback.sql

CREATE TABLE IF NOT EXISTS public.item_grant_receipts (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES public.store_products(id) ON DELETE RESTRICT,
  source_ref text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  PRIMARY KEY (user_id, product_id)
);
ALTER TABLE public.item_grant_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.item_grant_receipts FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.item_ownership_stats (
  product_id uuid PRIMARY KEY REFERENCES public.store_products(id) ON DELETE CASCADE,
  owners integer NOT NULL CHECK (owners >= 0),
  members integer NOT NULL CHECK (members >= 0),
  computed_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.item_ownership_stats ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.item_ownership_stats FROM PUBLIC, anon, authenticated;
