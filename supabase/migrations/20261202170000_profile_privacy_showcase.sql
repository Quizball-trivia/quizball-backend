-- Season 3 profile (changelog 4b27): who may see a member's Collection and play-time Stats. One row per member already
-- exists for the identity loadout; a missing row means the defaults (everyone). Additive: constant defaults (no table
-- rewrite), checks added NOT VALID (no scan under the lock) and validated in 20261202170001. Read and written by the
-- Season 3 backend only (SEASON3_PROFILE_ENABLED). (The file name keeps "showcase": the Showcase was dropped 12-02
-- before this ever ran anywhere but local; nothing for it is created.)
-- Rollback: supabase/rollback/20261202170000_profile_privacy_showcase_rollback.sql
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.user_profile_loadouts
  ADD COLUMN IF NOT EXISTS collection_visibility text NOT NULL DEFAULT 'everyone',
  ADD COLUMN IF NOT EXISTS stats_visibility text NOT NULL DEFAULT 'everyone';
ALTER TABLE public.user_profile_loadouts
  DROP CONSTRAINT IF EXISTS user_profile_loadouts_collection_visibility_check,
  DROP CONSTRAINT IF EXISTS user_profile_loadouts_stats_visibility_check;
ALTER TABLE public.user_profile_loadouts
  ADD CONSTRAINT user_profile_loadouts_collection_visibility_check CHECK (collection_visibility IN ('everyone', 'friends', 'only_me')) NOT VALID,
  ADD CONSTRAINT user_profile_loadouts_stats_visibility_check CHECK (stats_visibility IN ('everyone', 'friends', 'only_me')) NOT VALID;
