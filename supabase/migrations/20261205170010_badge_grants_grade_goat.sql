-- Season 3 season close: a season_tier grant's grade is the peak tier (1 = Academy … 11 = GOAT), so the grade check
-- widens from 1–10 to 1–11. Added NOT VALID (no scan under the brief ACCESS EXCLUSIVE lock); validated by
-- 20261205170020. Every existing row satisfies the wider check.
-- Rollback: supabase/rollback/20261205170010_badge_grants_grade_goat_rollback.sql
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE public.badge_grants
  DROP CONSTRAINT IF EXISTS chk_badge_grants_grade,
  ADD CONSTRAINT chk_badge_grants_grade CHECK (grade BETWEEN 1 AND 11) NOT VALID;
