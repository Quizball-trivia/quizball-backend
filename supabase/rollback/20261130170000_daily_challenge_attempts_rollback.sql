-- Rollback of 20261130170000_daily_challenge_attempts.sql (turn SEASON3_REWARDS_ENABLED off first).
SET LOCAL lock_timeout = '5s';
DROP TABLE IF EXISTS public.daily_challenge_attempts;
