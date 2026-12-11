-- Validates chk_badge_grants_grade, re-added NOT VALID by 20261205170010 (a scan under SHARE UPDATE EXCLUSIVE: reads
-- and writes go on).
-- Rollback: supabase/rollback/20261205170020_badge_grants_grade_goat_validate_rollback.sql
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE public.badge_grants VALIDATE CONSTRAINT chk_badge_grants_grade;
