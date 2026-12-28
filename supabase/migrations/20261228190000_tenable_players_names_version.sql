-- A list of footballers is read with one set of Russian, Greek and Arabic names (tenable_*_releases). A correction of
-- those names is a new version, so the list has to be able to move to it. Only that is allowed: a footballer list, to the
-- version that is active now, when it names every footballer of the list. Everything else stays written once.
-- Servers read the version once per process: the new names show after the next start, also in runs that began before.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

CREATE OR REPLACE FUNCTION public.tenable_ru_releases_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.kind = 'player'
     AND NEW.players_version IS DISTINCT FROM OLD.players_version
     AND to_jsonb(NEW) - 'players_version' IS NOT DISTINCT FROM to_jsonb(OLD) - 'players_version'
     AND EXISTS (SELECT 1 FROM public.wordgame_ru_versions WHERE version = NEW.players_version AND active)
     AND EXISTS (SELECT 1 FROM public.wordgame_players WHERE release_id = NEW.release_id)
     AND NOT EXISTS (SELECT 1 FROM public.wordgame_players p WHERE p.release_id = NEW.release_id AND NOT EXISTS (
       SELECT 1 FROM public.wordgame_ru_names n WHERE n.version = NEW.players_version AND n.pid = p.pid)) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'tenable_ru_releases rows are written once (a footballer list may only move to the active names)';
END $$;

CREATE OR REPLACE FUNCTION public.tenable_el_releases_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.kind = 'player'
     AND NEW.players_version IS DISTINCT FROM OLD.players_version
     AND to_jsonb(NEW) - 'players_version' IS NOT DISTINCT FROM to_jsonb(OLD) - 'players_version'
     AND EXISTS (SELECT 1 FROM public.wordgame_el_versions WHERE version = NEW.players_version AND active)
     AND EXISTS (SELECT 1 FROM public.wordgame_players WHERE release_id = NEW.release_id)
     AND NOT EXISTS (SELECT 1 FROM public.wordgame_players p WHERE p.release_id = NEW.release_id AND NOT EXISTS (
       SELECT 1 FROM public.wordgame_el_names n WHERE n.version = NEW.players_version AND n.pid = p.pid)) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'tenable_el_releases rows are written once (a footballer list may only move to the active names)';
END $$;

CREATE OR REPLACE FUNCTION public.tenable_ar_releases_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.kind = 'player'
     AND NEW.players_version IS DISTINCT FROM OLD.players_version
     AND to_jsonb(NEW) - 'players_version' IS NOT DISTINCT FROM to_jsonb(OLD) - 'players_version'
     AND EXISTS (SELECT 1 FROM public.wordgame_ar_versions WHERE version = NEW.players_version AND active)
     AND EXISTS (SELECT 1 FROM public.wordgame_players WHERE release_id = NEW.release_id)
     AND NOT EXISTS (SELECT 1 FROM public.wordgame_players p WHERE p.release_id = NEW.release_id AND NOT EXISTS (
       SELECT 1 FROM public.wordgame_ar_names n WHERE n.version = NEW.players_version AND n.pid = p.pid)) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'tenable_ar_releases rows are written once (a footballer list may only move to the active names)';
END $$;
