-- Auction 2.0 packs and prime ratings.
--
-- A footballer has ONE rating scale, owned by the player and the same in every pack:
--
--   football_players.auction_prime_rating   his best sustained level (every player)
--   football_players.auction_rating         the player today (only while he still plays)
--
-- A pack is a hand-built list of footballers; it only decides WHO is in. One
-- match is played with one pack (ranked draws at random from the active
-- ranked ones). The pack says which of the two ratings its cards use:
--
--   rating_basis 'prime'   all-time packs (Champions League, World Cup, Mixed)
--   rating_basis 'today'   packs about the current game (Today's stars)
--   rating_basis 'mixed'   a retired player at his prime; a player still playing as he is today, plus a
--                          second card at his prime when he is clearly past it (one of the two per match)
--
-- Additive only. Supersedes auction_categories (kept until the cutover).

ALTER TABLE public.football_players
  ADD COLUMN IF NOT EXISTS auction_prime_rating smallint,
  ADD COLUMN IF NOT EXISTS auction_prime_rating_source text NOT NULL DEFAULT 'formula';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_football_players_auction_prime_rating') THEN
    ALTER TABLE public.football_players
      ADD CONSTRAINT chk_football_players_auction_prime_rating
      CHECK (auction_prime_rating IS NULL OR auction_prime_rating BETWEEN 40 AND 99) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_football_players_auction_prime_rating_source') THEN
    ALTER TABLE public.football_players
      ADD CONSTRAINT chk_football_players_auction_prime_rating_source
      CHECK (auction_prime_rating_source IN ('formula', 'manual')) NOT VALID;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.auction_packs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  -- Display name per locale: {"en": "...", "ka": "..."}; "en" is the fallback.
  title jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(title) = 'object'),
  rating_basis text NOT NULL DEFAULT 'prime' CHECK (rating_basis IN ('prime', 'today', 'mixed')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  in_ranked_rotation boolean NOT NULL DEFAULT false,
  sort_order int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.auction_pack_cards (
  pack_id uuid NOT NULL REFERENCES public.auction_packs(id) ON DELETE CASCADE,
  football_player_id uuid NOT NULL REFERENCES public.football_players(id) ON DELETE CASCADE,
  -- Where he plays in this pack when it differs from football_players.position_group
  -- (a legend with no position on file, a winger filed as a midfielder).
  position_group text CHECK (position_group IS NULL OR position_group IN ('GK', 'DEF', 'MID', 'FWD')),
  -- False when his card as he is today does not belong in this pack (he no longer plays in that competition).
  today_card boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (pack_id, football_player_id)
);

CREATE INDEX IF NOT EXISTS idx_auction_packs_ranked
  ON public.auction_packs (sort_order) WHERE status = 'active' AND in_ranked_rotation;

DROP TRIGGER IF EXISTS trg_auction_packs_set_updated_at ON public.auction_packs;
CREATE TRIGGER trg_auction_packs_set_updated_at
  BEFORE UPDATE ON public.auction_packs
  FOR EACH ROW EXECUTE FUNCTION public.trigger_set_updated_at();

-- Server-only, like the rest of the auction content tables.
ALTER TABLE public.auction_packs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auction_pack_cards ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.auction_packs FROM PUBLIC, anon, authenticated;
REVOKE ALL PRIVILEGES ON TABLE public.auction_pack_cards FROM PUBLIC, anon, authenticated;
