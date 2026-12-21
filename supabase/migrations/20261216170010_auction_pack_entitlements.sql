-- Who may host which paid Auction pack. One row per (buyer, pack, purchase): a bundle bought after a single gives the
-- pack a second row, so refunding either purchase never takes away a pack the other still pays for. A pack is usable
-- while any of its rows has revoked_at NULL. A full refund or a lost dispute revokes that purchase's rows; a failed
-- refund or a won dispute clears revoked_at again. Server only (RLS on, no grants).
--
-- Rollback: supabase/rollback/20261216170000_auction_packs_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.auction_pack_entitlements (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  pack_slug text NOT NULL CHECK (pack_slug ~ '^[a-z0-9-]{1,32}$'),
  purchase_id uuid NOT NULL REFERENCES public.store_purchases(id) ON DELETE CASCADE,
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  PRIMARY KEY (user_id, pack_slug, purchase_id)
);
CREATE INDEX IF NOT EXISTS idx_auction_pack_entitlements_purchase ON public.auction_pack_entitlements (purchase_id);
ALTER TABLE public.auction_pack_entitlements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.auction_pack_entitlements FROM PUBLIC, anon, authenticated;
