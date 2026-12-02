-- Validates the checks 20261202170000 added NOT VALID (a scan under SHARE UPDATE EXCLUSIVE: reads and writes go on).
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.user_profile_loadouts VALIDATE CONSTRAINT user_profile_loadouts_collection_visibility_check;
ALTER TABLE public.user_profile_loadouts VALIDATE CONSTRAINT user_profile_loadouts_stats_visibility_check;
ALTER TABLE public.user_profile_loadouts VALIDATE CONSTRAINT user_profile_loadouts_showcase_check;
