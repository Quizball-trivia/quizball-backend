-- Arabic names for the word games: an immutable, versioned overlay keyed by the durable footballer id, shared by every
-- release, exactly like the Russian one (20261016130400_wordgame_ru_names.sql) plus up to four Arabic alternative
-- spellings per footballer (typed forms, read as aliases). Runs and rooms freeze the version they started with; at
-- most one version is active for new ones. The names themselves are loaded per environment, never by a migration.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

CREATE TABLE IF NOT EXISTS public.wordgame_ar_versions (
  version text PRIMARY KEY CHECK (version ~ '^[a-z0-9][a-z0-9-]{2,39}$'),
  fingerprint text NOT NULL,
  players integer NOT NULL CHECK (players > 0),
  sealed boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT false CHECK (NOT active OR sealed),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS wordgame_ar_versions_one_active ON public.wordgame_ar_versions (active) WHERE active;

CREATE TABLE IF NOT EXISTS public.wordgame_ar_names (
  version text NOT NULL REFERENCES public.wordgame_ar_versions(version) ON DELETE RESTRICT,
  pid text NOT NULL CHECK (length(pid) BETWEEN 1 AND 64),
  name_ar text NOT NULL CHECK (length(name_ar) BETWEEN 1 AND 80),
  game_name_ar text NOT NULL CHECK (length(game_name_ar) BETWEEN 1 AND 80),
  aliases_ar text[] NOT NULL DEFAULT '{}' CHECK (cardinality(aliases_ar) <= 4 AND array_position(aliases_ar, NULL) IS NULL),
  fame integer NOT NULL CHECK (fame BETWEEN 0 AND 100),
  PRIMARY KEY (version, pid)
);

-- Small transactions can append to a new set until readback verification seals it.
CREATE OR REPLACE FUNCTION public.wordgame_ar_names_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM public.wordgame_ar_versions WHERE version = NEW.version AND NOT sealed FOR SHARE;
    IF FOUND THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'Arabic version already sealed or missing';
  END IF;
  RAISE EXCEPTION 'Word game Arabic names never change';
END $$;
DROP TRIGGER IF EXISTS wordgame_ar_names_immutable ON public.wordgame_ar_names;
CREATE TRIGGER wordgame_ar_names_immutable BEFORE INSERT OR UPDATE OR DELETE ON public.wordgame_ar_names
  FOR EACH ROW EXECUTE FUNCTION public.wordgame_ar_names_immutable();
REVOKE ALL ON FUNCTION public.wordgame_ar_names_immutable() FROM PUBLIC, anon, authenticated;

-- Once sealed a version can only change its active flag.
CREATE OR REPLACE FUNCTION public.wordgame_ar_versions_fixed() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF (OLD.sealed AND NOT NEW.sealed) OR (NEW.version, NEW.fingerprint, NEW.players, NEW.created_at) IS DISTINCT FROM (OLD.version, OLD.fingerprint, OLD.players, OLD.created_at) THEN
    RAISE EXCEPTION 'Word game Arabic name versions never change (only active does)';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wordgame_ar_versions_fixed ON public.wordgame_ar_versions;
CREATE TRIGGER wordgame_ar_versions_fixed BEFORE UPDATE ON public.wordgame_ar_versions
  FOR EACH ROW EXECUTE FUNCTION public.wordgame_ar_versions_fixed();
REVOKE ALL ON FUNCTION public.wordgame_ar_versions_fixed() FROM PUBLIC, anon, authenticated;

ALTER TABLE public.wordgame_ar_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wordgame_ar_names ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.wordgame_ar_versions, public.wordgame_ar_names FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.wordgame_ar_versions, public.wordgame_ar_names TO service_role;
