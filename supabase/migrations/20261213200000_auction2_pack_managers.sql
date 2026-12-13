-- Auction 2.0: managers belong to packs.
-- A match auctions the managers of the pack it is played with, and only when the
-- pack has one for every seat. A manager may be in several packs.
CREATE TABLE IF NOT EXISTS public.auction_pack_managers (
  pack_id uuid NOT NULL REFERENCES public.auction_packs(id) ON DELETE CASCADE,
  manager_id uuid NOT NULL REFERENCES public.auction2_managers(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (pack_id, manager_id)
);

CREATE INDEX IF NOT EXISTS idx_auction_pack_managers_manager
  ON public.auction_pack_managers (manager_id);

-- Server-only, like the rest of the auction content tables.
ALTER TABLE public.auction_pack_managers ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.auction_pack_managers FROM PUBLIC, anon, authenticated;
