-- Season 3: the game-keyed rank layer (one rank per game and season) for every ranked 1v1 game. New, empty tables:
-- nothing reads or writes them until a season is opened by the cutover script and a game's ranked admission is switched
-- on. Private: RLS on, no client grants; only the server reads and writes them.
-- Rollback: supabase/rollback/20261130100001_rank_layer_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- One calendar for all games. No row is inserted here: seasons are opened and closed by an owner-approved operation per
-- environment (scripts/rank-season.ts), never by a migration.
CREATE TABLE IF NOT EXISTS public.seasons (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  number integer NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'open',
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz,
  -- A season of the old ladder: the ranked_reset_batches row that closed it.
  legacy_reset_batch_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_seasons_status CHECK (status IN ('open', 'closed')),
  CONSTRAINT chk_seasons_closed CHECK ((status = 'closed') = (ends_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_seasons_one_open ON public.seasons ((true)) WHERE status = 'open';
ALTER TABLE public.seasons ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.seasons FROM PUBLIC, anon, authenticated;

-- A player's rank in one game in one season. A guest plays on its own users row (subject_kind 'guest': provisional,
-- never on a board) until an account claims it; roster bots have rows too (subject_kind 'bot').
CREATE TABLE IF NOT EXISTS public.game_ratings (
  subject_kind text NOT NULL,
  subject_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  game_key text NOT NULL,
  season_id integer NOT NULL REFERENCES public.seasons(id),
  mmr real NOT NULL DEFAULT 1000,
  rp integer NOT NULL DEFAULT 0,
  placement_played smallint NOT NULL DEFAULT 0,
  games integer NOT NULL DEFAULT 0,
  wins integer NOT NULL DEFAULT 0,
  draws integer NOT NULL DEFAULT 0,
  losses integer NOT NULL DEFAULT 0,
  peak_rp integer NOT NULL DEFAULT 0,
  last_played_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (subject_id, game_key, season_id),
  CONSTRAINT chk_game_ratings_kind CHECK (subject_kind IN ('user', 'guest', 'bot')),
  CONSTRAINT chk_game_ratings_rp CHECK (rp >= 0 AND peak_rp >= 0),
  CONSTRAINT chk_game_ratings_counts CHECK (games >= 0 AND wins >= 0 AND draws >= 0 AND losses >= 0 AND placement_played >= 0)
);
CREATE INDEX IF NOT EXISTS idx_game_ratings_board ON public.game_ratings (game_key, season_id, rp DESC, updated_at, subject_id);
ALTER TABLE public.game_ratings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.game_ratings FROM PUBLIC, anon, authenticated;

-- Written when a rated table is seated: who may be rated for this match, under which season, ruleset and formula, and
-- each computer seat's pinned strength. A result without this row never touches a rank.
CREATE TABLE IF NOT EXISTS public.rated_admissions (
  source text NOT NULL,
  match_id uuid NOT NULL,
  game_key text NOT NULL,
  season_id integer NOT NULL REFERENCES public.seasons(id),
  ruleset text NOT NULL,
  formula_version integer NOT NULL,
  seats jsonb NOT NULL,
  -- The seats' user ids again, searchable: a player's results are settled in the order their matches ended, and that
  -- order must also see a match that ended without its outcome row yet.
  seat_user_ids uuid[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, match_id),
  CONSTRAINT chk_rated_admissions_source CHECK (source IN ('room', 'grid', 'zone'))
);
CREATE INDEX IF NOT EXISTS idx_rated_admissions_seats ON public.rated_admissions USING gin (seat_user_ids);
ALTER TABLE public.rated_admissions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rated_admissions FROM PUBLIC, anon, authenticated;

-- The immutable outcome of a rated match, committed with the match's end, and its place in the settlement queue
-- (settled_at IS NULL = waiting for the settle worker).
CREATE TABLE IF NOT EXISTS public.rated_outcomes (
  source text NOT NULL,
  match_id uuid NOT NULL,
  game_key text NOT NULL,
  -- Who sat in the match: a player's outcomes are settled in the order their matches ended.
  seat_user_ids uuid[] NOT NULL,
  outcome jsonb NOT NULL,
  finished_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  PRIMARY KEY (source, match_id),
  FOREIGN KEY (source, match_id) REFERENCES public.rated_admissions(source, match_id)
);
CREATE INDEX IF NOT EXISTS idx_rated_outcomes_pending ON public.rated_outcomes (next_attempt_at) WHERE settled_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_rated_outcomes_pending_seats ON public.rated_outcomes USING gin (seat_user_ids) WHERE settled_at IS NULL;
ALTER TABLE public.rated_outcomes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rated_outcomes FROM PUBLIC, anon, authenticated;

-- One receipt per rated seat: enough to explain or replay a change after the match's content is gone. `seat_user_id`
-- is who sat in the match; `rated_user_id` is whose rank moved (the account, when a guest's rank was claimed).
CREATE TABLE IF NOT EXISTS public.rating_changes (
  source text NOT NULL,
  match_id uuid NOT NULL,
  seat_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  rated_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  subject_kind text NOT NULL,
  game_key text NOT NULL,
  season_id integer NOT NULL REFERENCES public.seasons(id),
  result text NOT NULL,
  forfeit boolean NOT NULL DEFAULT false,
  old_mmr real NOT NULL,
  new_mmr real NOT NULL,
  old_rp integer NOT NULL,
  new_rp integer NOT NULL,
  delta_rp integer NOT NULL,
  placement_game_no smallint,
  repeat_factor real NOT NULL DEFAULT 1,
  opponent_kind text NOT NULL,
  opponent_user_id uuid,
  opponent_mmr real NOT NULL,
  opponent_skill real,
  coins integer NOT NULL DEFAULT 0,
  formula_version integer NOT NULL,
  event_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, match_id, seat_user_id),
  CONSTRAINT chk_rating_changes_result CHECK (result IN ('win', 'loss', 'draw')),
  CONSTRAINT chk_rating_changes_delta CHECK (new_rp = old_rp + delta_rp),
  CONSTRAINT chk_rating_changes_kinds CHECK (subject_kind IN ('user', 'guest', 'bot') AND opponent_kind IN ('user', 'guest', 'bot')),
  CONSTRAINT chk_rating_changes_coins CHECK (coins >= 0)
);
CREATE INDEX IF NOT EXISTS idx_rating_changes_rated ON public.rating_changes (rated_user_id, game_key, event_at DESC);
CREATE INDEX IF NOT EXISTS idx_rating_changes_pair ON public.rating_changes (rated_user_id, opponent_user_id, event_at DESC);
ALTER TABLE public.rating_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rating_changes FROM PUBLIC, anon, authenticated;

-- A guest's provisional ranks moved to the account it signed up as: once per guest.
CREATE TABLE IF NOT EXISTS public.rank_claims (
  guest_user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  member_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  link_type text NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_rank_claims_member ON public.rank_claims (member_user_id);
ALTER TABLE public.rank_claims ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rank_claims FROM PUBLIC, anon, authenticated;

-- The bot governor per game: one roster bot's skill trim in one game (the ranked ladder keeps its own on the profile).
CREATE TABLE IF NOT EXISTS public.game_bot_governor (
  bot_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  game_key text NOT NULL,
  adjustment real NOT NULL DEFAULT 0,
  winrate_ema real,
  winrate_samples integer NOT NULL DEFAULT 0,
  samples_at_adjustment integer NOT NULL DEFAULT 0,
  adjusted_at timestamptz,
  last_match_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bot_user_id, game_key)
);
ALTER TABLE public.game_bot_governor ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.game_bot_governor FROM PUBLIC, anon, authenticated;
