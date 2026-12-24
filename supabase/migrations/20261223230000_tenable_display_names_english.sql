-- tenable_display_names takes English rows: the corrected name of a club or country whose release name is not one
-- (a release cannot be edited). Widened NOT VALID, validated in the next migration under a weaker lock.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

ALTER TABLE public.tenable_display_names
  DROP CONSTRAINT IF EXISTS tenable_display_names_locale_check,
  ADD CONSTRAINT tenable_display_names_locale_check
    CHECK (locale IN ('en', 'pt', 'de', 'fr', 'es', 'el', 'it', 'id', 'ar')) NOT VALID;
