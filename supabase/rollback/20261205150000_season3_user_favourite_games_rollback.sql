-- Rollback for 20261205150000_season3_user_favourite_games.sql (drops the synced favourites; browsers keep their own).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DROP TABLE IF EXISTS public.user_favourite_games;
DROP TABLE IF EXISTS public.user_favourite_lists;
