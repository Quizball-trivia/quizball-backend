-- Season 3 Old Guard, frozen legacy XP (BACKEND-WAVE3-REVIEW-sol-6.2 P1): admin edits change users.total_xp without an
-- XP event, so the level at the cutover cannot be rebuilt later. The first scripts/old-guard-snapshot.ts --apply, run
-- at the cutover, pins the cutover (old_guard_cutover) and copies every eligible member's total_xp here in the same
-- statement; every later run reads only these values. No existing mechanism froze legacy XP
-- (SEASON3_LEGACY_SNAPSHOT_UNTIL only freezes the Classics). New, empty table. Private: RLS on, no client grants.
-- Rollback: supabase/rollback/20261205180030_season3_old_guard_frozen_xp_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.old_guard_frozen_xp (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  total_xp bigint NOT NULL,
  cutover_at timestamptz NOT NULL,
  frozen_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_old_guard_frozen_xp CHECK (total_xp >= 0)
);
ALTER TABLE public.old_guard_frozen_xp ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.old_guard_frozen_xp FROM PUBLIC, anon, authenticated;
