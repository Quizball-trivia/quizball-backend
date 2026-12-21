-- Rollback of 20261205170010_badge_grants_grade_goat.sql: back to grades 1–10. A GOAT grade (11) is a granted season
-- stamp and its frame's proof: while any exists this refuses instead of rewriting or deleting it. The table is locked
-- NOWAIT first, so no grade 11 can land between the check and the new constraint.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
DO $$
BEGIN
  LOCK TABLE public.badge_grants IN ACCESS EXCLUSIVE MODE NOWAIT;
  IF EXISTS (SELECT 1 FROM public.badge_grants WHERE grade > 10) THEN
    RAISE EXCEPTION 'badge_grants holds GOAT (grade 11) season stamps; the 1-10 check is not restored';
  END IF;
  ALTER TABLE public.badge_grants
    DROP CONSTRAINT IF EXISTS chk_badge_grants_grade,
    ADD CONSTRAINT chk_badge_grants_grade CHECK (grade BETWEEN 1 AND 10);
END $$;
COMMIT;
