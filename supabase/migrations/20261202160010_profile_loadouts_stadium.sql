-- Season 3 home stadium: the equipped one, one per account (the itemId of an owned profile stadium; null = the free
-- default). Own file: one nullable column, no rewrite. Read and written by the Season 3 backend only.
-- Rollback: supabase/rollback/20261202160010_profile_loadouts_stadium_rollback.sql
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.user_profile_loadouts ADD COLUMN IF NOT EXISTS stadium_item text;
