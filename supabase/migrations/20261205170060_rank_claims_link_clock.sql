-- Season 3 season close: the wall-clock time a guest link was written, for a rank claim made inside that link
-- (guest-journey.repo.ts). guest_journeys.linked_at keeps its legacy value (the transaction's start); a sign-up that
-- began before a season ended but waited on a lock and wrote its link after the end is told apart by this. NULL: a
-- claim repaired later by the reconciler, or made before this column (the close then uses the link's own linked_at).
-- Nullable, no default: metadata-only, a brief lock.
-- Rollback: supabase/rollback/20261205170060_rank_claims_link_clock_rollback.sql
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE public.rank_claims ADD COLUMN IF NOT EXISTS link_clock_at timestamptz;
