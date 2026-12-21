-- Season 3 daily streak: a local day with one online win (or, by config, one online game played), freezes (3 free,
-- hold up to the cap, bought with coins, earned at milestones), and a paid repair after a loss. New, empty tables:
-- nothing reads or writes them while SEASON3_REWARDS_ENABLED is off. Private: RLS on, no client grants.
-- Replaces the Matchday streak as "the streak" (reward_freeze_days / reward_profiles.freezes stop being written).
-- Rollback: supabase/rollback/20261203160000_season3_streaks_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The account's streak state and its lock (a finish locks users, then this row). `lost_*`: the run that ended and the
-- first day nothing covered (the repair window counts from it); cleared by a repair or a late win that heals the gap.
CREATE TABLE IF NOT EXISTS public.streak_profiles (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  freezes smallint NOT NULL DEFAULT 0,
  best integer NOT NULL DEFAULT 0,
  starter_at timestamptz,
  lost_run_end date,
  lost_day date,
  lost_length integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_streak_profiles_freezes CHECK (freezes BETWEEN 0 AND 100),
  CONSTRAINT chk_streak_profiles_best CHECK (best >= 0),
  CONSTRAINT chk_streak_profiles_lost CHECK ((lost_run_end IS NULL) = (lost_day IS NULL) AND (lost_day IS NULL) = (lost_length IS NULL))
);
ALTER TABLE public.streak_profiles ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.streak_profiles FROM PUBLIC, anon, authenticated;

-- One row per streak day: the local day of the first qualifying online result, under the rule in force then.
-- [first_at, ends_at) is the day's window (same non-overlapping windows as reward_matchdays).
CREATE TABLE IF NOT EXISTS public.streak_days (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  local_day date NOT NULL,
  time_zone text NOT NULL,
  first_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  rule text NOT NULL,
  finish_source text NOT NULL,
  finish_ref text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, local_day),
  CONSTRAINT chk_streak_days_rule CHECK (rule IN ('win', 'play')),
  CONSTRAINT chk_streak_days_window CHECK (ends_at > first_at)
);
CREATE INDEX IF NOT EXISTS idx_streak_days_window ON public.streak_days (user_id, first_at DESC);
CREATE INDEX IF NOT EXISTS idx_streak_days_finish ON public.streak_days (finish_source, finish_ref);
ALTER TABLE public.streak_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.streak_days FROM PUBLIC, anon, authenticated;

-- A missed day kept in the streak by a freeze or a repair: it joins the run around it and never adds to its length.
CREATE TABLE IF NOT EXISTS public.streak_cover_days (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  local_day date NOT NULL,
  kind text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, local_day),
  CONSTRAINT chk_streak_cover_days_kind CHECK (kind IN ('freeze', 'repair'))
);
ALTER TABLE public.streak_cover_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.streak_cover_days FROM PUBLIC, anon, authenticated;

-- Every freeze and coin movement of the streak, once (its key makes a retry a no-op): starter, earn (milestone), buy,
-- use, refund, repair. `coins` is what the player paid (buy, repair).
CREATE TABLE IF NOT EXISTS public.streak_ledger (
  key text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  freezes_delta smallint NOT NULL DEFAULT 0,
  coins integer NOT NULL DEFAULT 0,
  local_day date,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_streak_ledger_kind CHECK (kind IN ('starter', 'earn', 'buy', 'use', 'refund', 'repair')),
  CONSTRAINT chk_streak_ledger_coins CHECK (coins >= 0)
);
CREATE INDEX IF NOT EXISTS idx_streak_ledger_user ON public.streak_ledger (user_id, created_at DESC);
ALTER TABLE public.streak_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.streak_ledger FROM PUBLIC, anon, authenticated;

-- A finalized deletion tombstones the users row (nothing cascades): the streak's days, covers and profile go; the
-- ledger stays as the record of coins paid (same policy as the rewards ledger).
CREATE OR REPLACE FUNCTION public.streaks_on_account_deleted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM public.streak_profiles WHERE user_id = NEW.id;
  DELETE FROM public.streak_days WHERE user_id = NEW.id;
  DELETE FROM public.streak_cover_days WHERE user_id = NEW.id;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.streaks_on_account_deleted() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_streaks_on_account_deleted ON public.users;
CREATE TRIGGER trg_streaks_on_account_deleted
  AFTER UPDATE OF is_deleted ON public.users
  FOR EACH ROW
  WHEN (NEW.is_deleted AND NOT OLD.is_deleted)
  EXECUTE FUNCTION public.streaks_on_account_deleted();
