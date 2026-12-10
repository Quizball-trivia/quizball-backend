-- Rollback for 20261210120000_sky_shot_daily.sql.
-- Drops every Sky Shot day and run (boards and streaks included): export them first if they matter.
DROP TABLE IF EXISTS public.sky_shot_runs;
DROP TABLE IF EXISTS public.sky_shot_days;
