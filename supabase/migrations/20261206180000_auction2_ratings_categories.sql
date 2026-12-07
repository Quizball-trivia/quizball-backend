-- Auction 2.0: player ratings and card categories.
--
-- A rating is the number the simulated league is played on. It belongs to the
-- footballer (and to each of his seasons), not to a per-locale clue card, so
-- every language and card variant agrees on it.
--
--   football_players.auction_rating       the player today
--   player_season_snapshots.rating        the player in that season
--
-- Both are seeded by scripts/auction2-ratings-seed.ts (source 'formula') and
-- may be overwritten by an editor in HQ (source 'manual'); the seed never
-- touches a manual rating. A NULL rating is still playable: the server falls
-- back to the same formula at read time.
--
-- Additive only: nullable columns and constant defaults, so no table rewrite.

ALTER TABLE public.football_players
  ADD COLUMN IF NOT EXISTS auction_rating smallint,
  ADD COLUMN IF NOT EXISTS auction_rating_source text NOT NULL DEFAULT 'formula';

ALTER TABLE public.player_season_snapshots
  ADD COLUMN IF NOT EXISTS rating smallint,
  ADD COLUMN IF NOT EXISTS rating_source text NOT NULL DEFAULT 'formula';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_football_players_auction_rating') THEN
    ALTER TABLE public.football_players
      ADD CONSTRAINT chk_football_players_auction_rating
      CHECK (auction_rating IS NULL OR auction_rating BETWEEN 40 AND 99) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_football_players_auction_rating_source') THEN
    ALTER TABLE public.football_players
      ADD CONSTRAINT chk_football_players_auction_rating_source
      CHECK (auction_rating_source IN ('formula', 'manual')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_player_season_snapshots_rating') THEN
    ALTER TABLE public.player_season_snapshots
      ADD CONSTRAINT chk_player_season_snapshots_rating
      CHECK (rating IS NULL OR rating BETWEEN 40 AND 99) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_player_season_snapshots_rating_source') THEN
    ALTER TABLE public.player_season_snapshots
      ADD CONSTRAINT chk_player_season_snapshots_rating_source
      CHECK (rating_source IN ('formula', 'manual')) NOT VALID;
  END IF;
END $$;

-- A category is a saved filter over the card pool; one match draws all of its
-- lots from one category.
--
--   kind 'current'  players as they are today (rating = auction_rating)
--   kind 'season'   players as they were in one season (rating = that
--                   snapshot's rating); season_start_year 2018 = 2018/19
--
-- filters (all optional, combined with AND):
--   leagues            text[]  league slugs, as in player_season_snapshots.league_name
--   nationalities      text[]  as in football_players.nationality
--   minRating          int
--   maxRating          int
--   includePlayerIds   uuid[]  when present, ONLY these players
--   excludePlayerIds   uuid[]
CREATE TABLE IF NOT EXISTS public.auction_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  -- Display name per locale: {"en": "...", "ka": "..."}; "en" is the fallback.
  title jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(title) = 'object'),
  kind text NOT NULL CHECK (kind IN ('current', 'season')),
  season_start_year int CHECK (season_start_year IS NULL OR season_start_year BETWEEN 1990 AND 2100),
  filters jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(filters) = 'object'),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  -- Ranked matches draw their category at random from the active ones with this set.
  in_ranked_rotation boolean NOT NULL DEFAULT false,
  sort_order int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_auction_categories_season CHECK ((kind = 'season') = (season_start_year IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_auction_categories_ranked
  ON public.auction_categories (sort_order)
  WHERE status = 'active' AND in_ranked_rotation;

DROP TRIGGER IF EXISTS trg_auction_categories_set_updated_at ON public.auction_categories;
CREATE TRIGGER trg_auction_categories_set_updated_at
  BEFORE UPDATE ON public.auction_categories
  FOR EACH ROW EXECUTE FUNCTION public.trigger_set_updated_at();

-- Server-only, like the rest of the auction content tables.
ALTER TABLE public.auction_categories ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.auction_categories FROM PUBLIC, anon, authenticated;

-- The category ranked matches use until an editor adds more.
INSERT INTO public.auction_categories (slug, title, kind, status, in_ranked_rotation, sort_order)
VALUES (
  'current-stars',
  '{"en": "Today''s stars", "ka": "დღევანდელი ვარსკვლავები"}'::jsonb,
  'current',
  'active',
  true,
  0
)
ON CONFLICT (slug) DO NOTHING;
