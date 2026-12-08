-- Auction 2.0: managers, the last lots of the auction.
-- Each manager brings one style of play (a key of AUCTION2_MANAGER_STYLES in the backend).
-- A match auctions managers only when at least four active ones exist.
CREATE TABLE IF NOT EXISTS public.auction2_managers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  style text NOT NULL,
  image_url text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.auction2_managers ENABLE ROW LEVEL SECURITY;
