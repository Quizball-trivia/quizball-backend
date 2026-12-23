-- Separate transaction from the CHECK replacement: validation allows writes.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.tenable_display_names VALIDATE CONSTRAINT tenable_display_names_locale_check;
