-- Season 3 season close (docs/season3/BACKEND-COMPLETION-PLAN.md W5, PROGRESSION-SYSTEM.md §2.3, ECONOMY-V2-PRICES.md §3,
-- BADGES-TITLES-FRAMES-BUILD-PLAN.md §3.4): the close job's frozen snapshot and its receipts. Run by hand
-- (scripts/season-close.ts); nothing on the server reads or writes these tables. New, empty tables. Private: RLS on, no
-- client grants.
-- Rollback: supabase/rollback/20261205170000_season_close_tables_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- One close per rank season: written with its snapshot in one transaction, so a resumed close never re-reads live ranks.
CREATE TABLE IF NOT EXISTS public.season_close_runs (
  season_id integer PRIMARY KEY REFERENCES public.seasons(id),
  season_number integer NOT NULL,
  policy_version integer NOT NULL,
  placements integer NOT NULL,
  accounts integer NOT NULL,
  snapshot_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
ALTER TABLE public.season_close_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.season_close_runs FROM PUBLIC, anon, authenticated;

-- The frozen recipients: one row per placed human account and ranked game, with the season peak (what pays) and the
-- final RP (kept as a record). grade: the peak tier, 1 = Academy … 11 = GOAT.
CREATE TABLE IF NOT EXISTS public.season_close_placements (
  season_id integer NOT NULL REFERENCES public.season_close_runs(season_id),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  game_key text NOT NULL,
  peak_rp integer NOT NULL,
  final_rp integer NOT NULL,
  grade smallint NOT NULL,
  games integer NOT NULL,
  wins integer NOT NULL,
  PRIMARY KEY (season_id, user_id, game_key),
  CONSTRAINT chk_season_close_placements_grade CHECK (grade BETWEEN 1 AND 11),
  CONSTRAINT chk_season_close_placements_rp CHECK (peak_rp >= 0 AND final_rp >= 0)
);
ALTER TABLE public.season_close_placements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.season_close_placements FROM PUBLIC, anon, authenticated;

-- One receipt per season, account and reward, written in the recipient's transaction with the reward itself: an
-- interrupted close resumes where it stopped and a rerun writes nothing. reward_key: 'stamp' (the account's season
-- record, once per season), 'tier:<game>' (the season_tier badge grant, ref = its id), 'item:<game>' (the season
-- frame's earn receipt, ref = the product id), 'coins' (by the best peak; wallet_delta_minor is what reached the
-- wallet, debt_repaid_minor what repaid coin debt).
CREATE TABLE IF NOT EXISTS public.season_close_receipts (
  season_id integer NOT NULL REFERENCES public.season_close_runs(season_id),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  reward_key text NOT NULL,
  kind text NOT NULL,
  ref text,
  coins integer NOT NULL DEFAULT 0,
  wallet_delta_minor bigint NOT NULL DEFAULT 0,
  debt_repaid_minor bigint NOT NULL DEFAULT 0,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (season_id, user_id, reward_key),
  CONSTRAINT chk_season_close_receipts_kind CHECK (kind IN ('stamp', 'tier', 'item', 'coins')),
  CONSTRAINT chk_season_close_receipts_amounts CHECK (coins >= 0 AND debt_repaid_minor >= 0)
);
ALTER TABLE public.season_close_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.season_close_receipts FROM PUBLIC, anon, authenticated;
