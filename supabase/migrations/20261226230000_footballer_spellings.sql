-- Every way people write a footballer's name (spellings by ear, habitual misspellings, nicknames), in every language: an
-- immutable, versioned list keyed by the durable footballer id, read by every typed game beside the release's own names.
-- At most one version is active; switching to another (or to none) is the undo. The spellings are content: they are loaded
-- per environment by scripts/footballer-spellings-seed.ts, never by a migration.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

CREATE TABLE IF NOT EXISTS public.footballer_spelling_versions (
  version text PRIMARY KEY CHECK (version ~ '^[a-z0-9][a-z0-9-]{2,39}$'),
  fingerprint text NOT NULL,
  players integer NOT NULL CHECK (players > 0),
  sealed boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT false CHECK (NOT active OR sealed),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS footballer_spelling_versions_one_active ON public.footballer_spelling_versions (active) WHERE active;

CREATE TABLE IF NOT EXISTS public.footballer_spellings (
  version text NOT NULL REFERENCES public.footballer_spelling_versions(version) ON DELETE RESTRICT,
  pid text NOT NULL CHECK (length(pid) BETWEEN 1 AND 64),
  spellings text[] NOT NULL CHECK (cardinality(spellings) BETWEEN 1 AND 120 AND array_position(spellings, NULL) IS NULL),
  PRIMARY KEY (version, pid)
);

-- Small transactions can append to a new version until readback verification seals it.
CREATE OR REPLACE FUNCTION public.footballer_spellings_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM public.footballer_spelling_versions WHERE version = NEW.version AND NOT sealed FOR SHARE;
    IF FOUND THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'Spelling version already sealed or missing';
  END IF;
  RAISE EXCEPTION 'Footballer spellings never change (load another version)';
END $$;
DROP TRIGGER IF EXISTS footballer_spellings_immutable ON public.footballer_spellings;
CREATE TRIGGER footballer_spellings_immutable BEFORE INSERT OR UPDATE OR DELETE ON public.footballer_spellings
  FOR EACH ROW EXECUTE FUNCTION public.footballer_spellings_immutable();
REVOKE ALL ON FUNCTION public.footballer_spellings_immutable() FROM PUBLIC, anon, authenticated;

-- Once sealed a version can only change its active flag.
CREATE OR REPLACE FUNCTION public.footballer_spelling_versions_fixed() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF (OLD.sealed AND NOT NEW.sealed) OR (NEW.version, NEW.fingerprint, NEW.players, NEW.created_at) IS DISTINCT FROM (OLD.version, OLD.fingerprint, OLD.players, OLD.created_at) THEN
    RAISE EXCEPTION 'Footballer spelling versions never change (only active does)';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS footballer_spelling_versions_fixed ON public.footballer_spelling_versions;
CREATE TRIGGER footballer_spelling_versions_fixed BEFORE UPDATE ON public.footballer_spelling_versions
  FOR EACH ROW EXECUTE FUNCTION public.footballer_spelling_versions_fixed();
REVOKE ALL ON FUNCTION public.footballer_spelling_versions_fixed() FROM PUBLIC, anon, authenticated;

ALTER TABLE public.footballer_spelling_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.footballer_spellings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.footballer_spelling_versions, public.footballer_spellings FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.footballer_spelling_versions, public.footballer_spellings TO service_role;
-- The row triggers do not see a TRUNCATE.
REVOKE TRUNCATE ON public.footballer_spelling_versions, public.footballer_spellings FROM service_role;
