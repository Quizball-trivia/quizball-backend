-- Season 3 rewards: the Matchday (account-day) calendar and streak, first-finish pay per game and UTC day, and one
-- receipt per reward. New, empty tables: nothing reads or writes them while SEASON3_REWARDS_ENABLED is off. Private:
-- RLS on, no client grants; only the server reads and writes them.
-- Rollback: supabase/rollback/20261130150000_rewards_ledger_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The player's day: their own IANA zone (set from the browser, else a country default, else UTC). Also the account's
-- lock for every Matchday decision (a finish locks this row first, then its UTC day row).
CREATE TABLE IF NOT EXISTS public.reward_profiles (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  time_zone text NOT NULL,
  zone_source text NOT NULL,
  zone_set_at timestamptz NOT NULL DEFAULT now(),
  -- The zone before the last change: a late finish from before `zone_set_at` is dated in it.
  previous_zone text,
  -- Streak freezes: 1 free a week (Monday weeks in the player's zone), at most 2 held, used automatically on a missed
  -- day when the next Matchday opens; never sold. `freeze_week`: the Monday of the last week granted.
  freezes smallint NOT NULL DEFAULT 0,
  freeze_week date,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_reward_profiles_zone_source CHECK (zone_source IN ('browser', 'country', 'default')),
  CONSTRAINT chk_reward_profiles_freezes CHECK (freezes BETWEEN 0 AND 2)
);
ALTER TABLE public.reward_profiles ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reward_profiles FROM PUBLIC, anon, authenticated;

-- One row per Matchday: a local day (in the zone in force at that day's first verified finish) with a counted finish.
-- `number` is the account's n-th Matchday (the calendar position; a missed day pauses it, nothing resets it).
-- [first_finish_at, ends_at) is the Matchday's window: windows never overlap, so a zone change can't open a day early.
CREATE TABLE IF NOT EXISTS public.reward_matchdays (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  local_day date NOT NULL,
  time_zone text NOT NULL,
  number integer NOT NULL,
  first_finish_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  finish_source text NOT NULL,
  finish_ref text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, local_day),
  CONSTRAINT uq_reward_matchdays_number UNIQUE (user_id, number),
  CONSTRAINT chk_reward_matchdays_number CHECK (number >= 1),
  CONSTRAINT chk_reward_matchdays_window CHECK (ends_at > first_finish_at)
);
CREATE INDEX IF NOT EXISTS idx_reward_matchdays_window ON public.reward_matchdays (user_id, first_finish_at DESC);
ALTER TABLE public.reward_matchdays ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reward_matchdays FROM PUBLIC, anon, authenticated;

-- A missed day a streak freeze covered: it joins the run around it (it never counts as a Matchday).
CREATE TABLE IF NOT EXISTS public.reward_freeze_days (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  local_day date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, local_day)
);
ALTER TABLE public.reward_freeze_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reward_freeze_days FROM PUBLIC, anon, authenticated;

-- The caps' day (UTC): games and dailies that paid a first finish, and the coins this module paid that day.
CREATE TABLE IF NOT EXISTS public.reward_days (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  utc_day date NOT NULL,
  games smallint NOT NULL DEFAULT 0,
  dailies smallint NOT NULL DEFAULT 0,
  coins integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, utc_day),
  CONSTRAINT chk_reward_days_counts CHECK (games >= 0 AND dailies >= 0 AND coins >= 0)
);
ALTER TABLE public.reward_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reward_days FROM PUBLIC, anon, authenticated;

-- Every server-observed finish this module was told about, once (its key makes a retry a no-op), and what it counted
-- for. `outcome`: counted (a Matchday and/or a first finish), replay (the game was already paid that UTC day), capped
-- (the day's game or daily limit), not_eligible (too short, no answer, walked out, not a member).
CREATE TABLE IF NOT EXISTS public.reward_finishes (
  source text NOT NULL,
  ref text NOT NULL,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  game_key text NOT NULL,
  kind text NOT NULL,
  finished_at timestamptz NOT NULL,
  good boolean NOT NULL DEFAULT false,
  outcome text NOT NULL,
  reason text,
  local_day date,
  utc_day date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, ref, user_id),
  CONSTRAINT chk_reward_finishes_kind CHECK (kind IN ('game', 'daily', 'ranked')),
  CONSTRAINT chk_reward_finishes_outcome CHECK (outcome IN ('counted', 'replay', 'capped', 'not_eligible'))
);
CREATE INDEX IF NOT EXISTS idx_reward_finishes_user ON public.reward_finishes (user_id, created_at DESC);
ALTER TABLE public.reward_finishes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reward_finishes FROM PUBLIC, anon, authenticated;

-- The ledger: one receipt per reward, keyed so a reward can be paid only once (e.g. first:<user>:<utc day>:<game>,
-- matchday:<user>:<local day>, streak:<user>:<season>:<days>). The only writer of this module's coins.
CREATE TABLE IF NOT EXISTS public.reward_receipts (
  key text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  coins integer NOT NULL DEFAULT 0,
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  game_key text,
  utc_day date,
  local_day date,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  finish_source text NOT NULL,
  finish_ref text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_reward_receipts_kind CHECK (kind IN ('first_finish', 'matchday', 'streak', 'streak_30', 'debut', 'guest_tray')),
  CONSTRAINT chk_reward_receipts_coins CHECK (coins >= 0)
);
CREATE INDEX IF NOT EXISTS idx_reward_receipts_user ON public.reward_receipts (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reward_receipts_finish ON public.reward_receipts (finish_source, finish_ref);
ALTER TABLE public.reward_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reward_receipts FROM PUBLIC, anon, authenticated;

-- A finish whose rewards could not be recorded inside its game's transaction (written in that same transaction, so a
-- committed finish is never lost); the worker records it and deletes the row. Recording is idempotent by finish key.
CREATE TABLE IF NOT EXISTS public.reward_pending (
  source text NOT NULL,
  ref text NOT NULL,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  input jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, ref, user_id)
);
CREATE INDEX IF NOT EXISTS idx_reward_pending_due ON public.reward_pending (next_attempt_at);
ALTER TABLE public.reward_pending ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reward_pending FROM PUBLIC, anon, authenticated;

-- One row, written when a replica runs with the rewards on: ranked results that ended before the latest activation
-- never count (the flag going on must not pay the days before it).
CREATE TABLE IF NOT EXISTS public.reward_activation (
  id boolean PRIMARY KEY DEFAULT true,
  activated_at timestamptz NOT NULL DEFAULT now(),
  -- Refreshed by every replica running with the rewards on; a gap (the flag was off) moves `activated_at` on, so the
  -- ranked results of an off period never count when it comes back on.
  heartbeat_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_reward_activation_one CHECK (id)
);
ALTER TABLE public.reward_activation ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reward_activation FROM PUBLIC, anon, authenticated;

-- The guest tray (PROGRESSION R15): what a guest session's verified finishes earned, kept until a genuine sign-up claims
-- it once (one claim per guest session and per account): Matchday 1, Debut and coins (≤ 3,000 together with the
-- guest's held ranked coins). Keyed by the guest session (guest_sessions.id).
CREATE TABLE IF NOT EXISTS public.reward_guest_trays (
  guest_id uuid PRIMARY KEY,
  first_finish_at timestamptz,
  coins integer NOT NULL DEFAULT 0,
  debut boolean NOT NULL DEFAULT false,
  claimed_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  claimed_at timestamptz,
  claimed_coins integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_reward_guest_trays_coins CHECK (coins >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_reward_guest_trays_claimed_by ON public.reward_guest_trays (claimed_by) WHERE claimed_by IS NOT NULL;
ALTER TABLE public.reward_guest_trays ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reward_guest_trays FROM PUBLIC, anon, authenticated;

-- A guest's finishes, once each, and its first finish per game and UTC day (the same caps as a member's).
CREATE TABLE IF NOT EXISTS public.reward_guest_finishes (
  source text NOT NULL,
  ref text NOT NULL,
  guest_id uuid NOT NULL REFERENCES public.reward_guest_trays(guest_id) ON DELETE CASCADE,
  game_key text NOT NULL,
  kind text NOT NULL,
  utc_day date NOT NULL,
  coins integer NOT NULL DEFAULT 0,
  outcome text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, ref, guest_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_reward_guest_finishes_first ON public.reward_guest_finishes (guest_id, utc_day, game_key) WHERE coins > 0;
ALTER TABLE public.reward_guest_finishes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reward_guest_finishes FROM PUBLIC, anon, authenticated;

-- A finalized deletion tombstones the users row (never deleted), so nothing cascades: the account's zone, Matchdays
-- and day counters go; the ledger (receipts, finishes) stays as the record of what was paid.
CREATE OR REPLACE FUNCTION public.rewards_on_account_deleted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM public.reward_profiles WHERE user_id = NEW.id;
  DELETE FROM public.reward_matchdays WHERE user_id = NEW.id;
  DELETE FROM public.reward_days WHERE user_id = NEW.id;
  DELETE FROM public.reward_pending WHERE user_id = NEW.id;
  DELETE FROM public.reward_freeze_days WHERE user_id = NEW.id;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.rewards_on_account_deleted() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_rewards_on_account_deleted ON public.users;
CREATE TRIGGER trg_rewards_on_account_deleted
  AFTER UPDATE OF is_deleted ON public.users
  FOR EACH ROW
  WHEN (NEW.is_deleted AND NOT OLD.is_deleted)
  EXECUTE FUNCTION public.rewards_on_account_deleted();
