-- The games read without the list when no version is active: that is the first undo (UPDATE … SET active = false). This
-- drops the tables, once no running server reads them.
SET LOCAL lock_timeout = '2s';
DROP TABLE IF EXISTS public.footballer_spellings;
DROP TABLE IF EXISTS public.footballer_spelling_versions;
DROP FUNCTION IF EXISTS public.footballer_spellings_immutable();
DROP FUNCTION IF EXISTS public.footballer_spelling_versions_fixed();
