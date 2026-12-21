-- Season 3 Old Guard (IDENTITY-AND-COLLECTION.md #48, BACKEND-COMPLETION-PLAN.md W5): legacy level 20+ at the Season 3
-- cutover, snapshotted once by hand (scripts/old-guard-snapshot.ts --apply is the only writer).
-- old_guard_cutover: the cutover instant, pinned by the first --apply (a run with another instant is refused);
-- old_guard_receipts: one per member granted, with the legacy XP and level at the cutover (the frozen Career record).
-- New, empty tables. Private: RLS on, no client grants.
-- Rollback: supabase/rollback/20261205180010_season3_old_guard_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.old_guard_cutover (
  id boolean PRIMARY KEY DEFAULT true,
  cutover_at timestamptz NOT NULL,
  pinned_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_old_guard_cutover_one CHECK (id)
);
ALTER TABLE public.old_guard_cutover ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.old_guard_cutover FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.old_guard_receipts (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  cutover_at timestamptz NOT NULL,
  legacy_xp bigint NOT NULL,
  legacy_level integer NOT NULL,
  grant_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_old_guard_receipts_level CHECK (legacy_level >= 1 AND legacy_xp >= 0)
);
ALTER TABLE public.old_guard_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.old_guard_receipts FROM PUBLIC, anon, authenticated;
