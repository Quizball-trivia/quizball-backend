-- Auction 2.0: the photograph shown for a footballer, and who to credit for it.
-- Only freely licensed pictures (Wikimedia Commons: public domain, CC0, CC BY, CC BY-SA)
-- go in here, cropped to one framing. Once this table exists the auction shows
-- these pictures and no others; a footballer without a row is shown by his initials.
CREATE TABLE IF NOT EXISTS public.auction2_player_photos (
  football_player_id uuid PRIMARY KEY REFERENCES public.football_players(id) ON DELETE CASCADE,
  image_url text NOT NULL,
  source_url text NOT NULL,
  author text,
  licence text NOT NULL,
  licence_url text,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.auction2_player_photos ENABLE ROW LEVEL SECURITY;
