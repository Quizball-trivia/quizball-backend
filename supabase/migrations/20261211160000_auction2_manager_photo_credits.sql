-- Auction 2.0: who to credit for a manager's photograph. As for footballers, only freely
-- licensed pictures are used (Wikimedia Commons: public domain, CC0, CC BY, CC BY-SA);
-- the credits page lists them next to the players'.
ALTER TABLE public.auction2_managers
  ADD COLUMN IF NOT EXISTS photo_source_url text,
  ADD COLUMN IF NOT EXISTS photo_author text,
  ADD COLUMN IF NOT EXISTS photo_licence text,
  ADD COLUMN IF NOT EXISTS photo_licence_url text;
