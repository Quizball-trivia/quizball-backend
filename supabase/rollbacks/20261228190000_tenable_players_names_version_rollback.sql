-- Undoes 20261228190000_tenable_players_names_version.sql: no row may change at all again. The rows stay as they are.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
CREATE OR REPLACE FUNCTION public.tenable_ru_releases_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION 'tenable_ru_releases rows are written once (a release keeps its Russian names)';
END $$;
CREATE OR REPLACE FUNCTION public.tenable_el_releases_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION 'tenable_el_releases rows are written once (a release keeps its Greek names)';
END $$;
CREATE OR REPLACE FUNCTION public.tenable_ar_releases_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION 'tenable_ar_releases rows are written once (a release keeps its Arabic names)';
END $$;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261228190000';
  END IF;
END $$;
COMMIT;
