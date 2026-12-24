-- Undoes 20261224220000_question_checker.sql. Questions the checker took off stay off; what it found about bank
-- questions goes with it (Kick Off's own checks stay).
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DELETE FROM harness.content_rounds WHERE game = 'bank';
DELETE FROM public.content_checks WHERE game = 'bank';
DELETE FROM harness.policies WHERE key IN ('content_check.bank.on', 'content_check.bank.per_day');
DROP TABLE IF EXISTS harness.question_check_tests;
DROP TABLE IF EXISTS harness.question_watch;
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261224220000';
COMMIT;
