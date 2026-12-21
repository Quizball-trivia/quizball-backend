-- Season 3 unlock feed (docs/season3/UNLOCK-MOMENT.md, BACKEND-COMPLETION-PLAN.md W4): one row per collectible a member
-- newly earned (an earned item that was not held before, a badge's new grade, a newly granted title), announced once
-- across devices. A presentation table only: earn receipts (item_grant_receipts) and badge grants stay the record of
-- ownership. New, empty table: nothing reads or writes it while SEASON3_UNLOCKS_ENABLED is off. No backfill: what members
-- already hold is never announced (only grants written after the switch-on create rows). Private: RLS on, no client
-- grants.
-- Rollback: supabase/rollback/20261205140000_season3_unlock_events_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ref: item = the product id; badge = '<badge_key>:<scope_key>:g<grade>' (one row per grade); title =
-- '<title id>:grant:<grant id>' (a grant can carry several titles). payload: what the read needs to check the record
-- still stands (grant id, grade) and to draw it. claimed_at: handed to one device for display (a claim older than two
-- minutes may be taken again); seen_at: shown. created_at is the clock time, so events of one transaction keep order.
CREATE TABLE IF NOT EXISTS public.unlock_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  ref text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  claimed_at timestamptz,
  seen_at timestamptz,
  CONSTRAINT uq_unlock_events_ref UNIQUE (user_id, kind, ref),
  CONSTRAINT chk_unlock_events_kind CHECK (kind IN ('item', 'badge', 'title')),
  CONSTRAINT chk_unlock_events_ref CHECK (length(ref) BETWEEN 1 AND 200)
);
-- New and empty, so built in place: the claim and the pending count read a member's unseen rows in order.
CREATE INDEX IF NOT EXISTS idx_unlock_events_unseen ON public.unlock_events (user_id, created_at) WHERE seen_at IS NULL;
ALTER TABLE public.unlock_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.unlock_events FROM PUBLIC, anon, authenticated;

-- A finalized deletion tombstones the users row (nothing cascades): the account's unlock rows go (as the streak's days).
CREATE OR REPLACE FUNCTION public.unlock_events_on_account_deleted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM public.unlock_events WHERE user_id = NEW.id;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.unlock_events_on_account_deleted() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_unlock_events_on_account_deleted ON public.users;
CREATE TRIGGER trg_unlock_events_on_account_deleted
  AFTER UPDATE OF is_deleted ON public.users
  FOR EACH ROW
  WHEN (NEW.is_deleted AND NOT OLD.is_deleted)
  EXECUTE FUNCTION public.unlock_events_on_account_deleted();
