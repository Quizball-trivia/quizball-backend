-- Season 3 rank layer, follow-ups (all additive; the tables are new and only written while a game's ranked queue is on).
-- 1. Coins a guest earns are held on the receipt and paid once at sign-up, capped per guest record (owner, 2026-11-29).
-- 2. Walk-outs at the ready gate of a rated match are counted per player (no penalty yet: pilot data decides).
-- 3. Account deletion: when an account's deletion is finalized, its ranks, claims and searches go with it.
-- Rollback: supabase/rollback/20261130100020_rank_layer_followups_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- A database that got rated_admissions before its searchable seat ids existed (a pilot environment) gets them here.
ALTER TABLE public.rated_admissions ADD COLUMN IF NOT EXISTS seat_user_ids uuid[];
UPDATE public.rated_admissions SET seat_user_ids = ARRAY(SELECT (e->>'userId')::uuid FROM jsonb_array_elements(seats) e) WHERE seat_user_ids IS NULL;
ALTER TABLE public.rated_admissions ALTER COLUMN seat_user_ids SET NOT NULL;
CREATE INDEX IF NOT EXISTS idx_rated_admissions_seats ON public.rated_admissions USING gin (seat_user_ids);

ALTER TABLE public.rating_changes ADD COLUMN IF NOT EXISTS held_coins integer NOT NULL DEFAULT 0;
ALTER TABLE public.rank_claims ADD COLUMN IF NOT EXISTS coins_paid integer NOT NULL DEFAULT 0;
-- Why a receipt's coins are what they are ('paid', 'daily_limit', 'participation', 'forfeit'): the result screen says so.
ALTER TABLE public.rating_changes ADD COLUMN IF NOT EXISTS coin_rule text;
-- Coins decided at settlement but waiting for the producing game's own check (coin_rule 'held'): released to the wallet
-- (coin_rule 'paid') or voided (coin_rule 'voided') later, once.
ALTER TABLE public.rating_changes ADD COLUMN IF NOT EXISTS pending_coins integer NOT NULL DEFAULT 0;

-- One claim per guest (the primary key) AND one per account: a second guest record can never add its rank or its
-- held coins to an account that already took one.
DROP INDEX IF EXISTS public.idx_rank_claims_member;
CREATE UNIQUE INDEX IF NOT EXISTS uq_rank_claims_member ON public.rank_claims (member_user_id);

-- Review signals only (never an automatic penalty): two people seated together from the same address bucket (a
-- household, a school, or one person with two accounts). The search keeps a hash of its bucket, the admission the flag.
ALTER TABLE public.room_searches ADD COLUMN IF NOT EXISTS ip_hash text;
ALTER TABLE public.rated_admissions ADD COLUMN IF NOT EXISTS signals jsonb;

-- Ranked coins per account and UTC day: every ranked payout goes through this row (locked in the settlement), so a
-- daily allowance can be enforced there atomically once its numbers are decided. Today it only counts.
CREATE TABLE IF NOT EXISTS public.ranked_coin_days (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  utc_day date NOT NULL,
  matches integer NOT NULL DEFAULT 0,
  coins integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, utc_day)
);
ALTER TABLE public.ranked_coin_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ranked_coin_days FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.rank_gate_leaves (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  game_key text NOT NULL,
  season_id integer NOT NULL REFERENCES public.seasons(id),
  leaves integer NOT NULL DEFAULT 0,
  last_left_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, game_key, season_id)
);
ALTER TABLE public.rank_gate_leaves ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rank_gate_leaves FROM PUBLIC, anon, authenticated;

-- A finalized deletion tombstones the users row (it is never deleted), so nothing cascades. A trigger rather than a
-- new body for finalize_pending_account_deletions(): that function is reproduced verbatim by every migration that
-- extends it, and this keeps the rank layer out of that chain. Receipts (rating_changes) stay, like the old ladder's:
-- the opponent's history needs them and they carry no personal data beyond the tombstoned id.
CREATE OR REPLACE FUNCTION public.rank_layer_on_account_deleted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM public.game_ratings WHERE subject_id = NEW.id;
  -- The claim row stays: a late result of the guest's seat must still resolve to this (deleted) account and be dropped,
  -- never fall back to the guest.
  DELETE FROM public.rank_gate_leaves WHERE user_id = NEW.id;
  DELETE FROM public.ranked_coin_days WHERE user_id = NEW.id;
  -- Searches are left alone (a seating in flight holds its search row and needs this user's row: deleting here would
  -- take those locks in the opposite order). An open one ends by its own time limit; ended ones are purged after a week.
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.rank_layer_on_account_deleted() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_rank_layer_on_account_deleted ON public.users;
CREATE TRIGGER trg_rank_layer_on_account_deleted
  AFTER UPDATE OF is_deleted ON public.users
  FOR EACH ROW
  WHEN (NEW.is_deleted AND NOT OLD.is_deleted)
  EXECUTE FUNCTION public.rank_layer_on_account_deleted();
