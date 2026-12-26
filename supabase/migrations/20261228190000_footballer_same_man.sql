-- Footballers a word-game release holds under two ids: which ids are one man. Frozen with every release and every
-- version of its Russian, Greek and Arabic names, in the transaction that writes them, from the links Tic Tac Toe's
-- active answers keep at that moment: every server reads the same map for as long as the release lives, whatever
-- becomes active later. Ids only; the names stay in the release. Newer links come in with a new release or version;
-- for one in use, a migration that empties its rows and freezes it again, so that they arrive with a deploy.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.footballer_same_man (
  kind text NOT NULL CHECK (kind IN ('release', 'ru', 'el', 'ar')),
  version text NOT NULL,
  pid text NOT NULL,
  same_as text NOT NULL CHECK (same_as <> pid),
  PRIMARY KEY (kind, version, pid, same_as)
);
ALTER TABLE public.footballer_same_man ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.footballer_same_man FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.footballer_same_man TO service_role;

-- A release id is a record's own id, or its Wikidata number for a footballer who had no record. The number written on a
-- legend's card is not checked, so it links nobody; nor does a link between men born years apart.
-- A version that has its map keeps it: links of two moments are never mixed.
CREATE OR REPLACE FUNCTION public.freeze_footballer_same_man(of_kind text, of_version text) RETURNS void LANGUAGE sql SET search_path = '' AS $$
  INSERT INTO public.footballer_same_man (kind, version, pid, same_as)
  SELECT DISTINCT of_kind, of_version, s.id::text, other.id
    FROM public.football_grid_judge_player_identities i
    JOIN public.football_grid_judge_versions v ON v.id = i.judge_version_id AND v.status = 'active'
    JOIN public.football_players s ON s.id = i.stub_player_id
    JOIN public.football_players c ON c.id = i.canonical_player_id
   CROSS JOIN LATERAL unnest(ARRAY[c.id::text,
           CASE WHEN s.transfermarkt_id LIKE 'legend:%' THEN NULL ELSE 'wd:' || s.wikidata_id END,
           CASE WHEN c.transfermarkt_id LIKE 'legend:%' THEN NULL ELSE 'wd:' || c.wikidata_id END]) AS other(id)
   WHERE other.id IS NOT NULL AND other.id <> s.id::text
     AND NOT EXISTS (SELECT 1 FROM public.footballer_same_man WHERE kind = of_kind AND version = of_version)
     AND (s.date_of_birth IS NULL OR c.date_of_birth IS NULL
          OR abs(extract(year FROM s.date_of_birth) - extract(year FROM c.date_of_birth)) <= 1)
  ON CONFLICT DO NOTHING
$$;

CREATE OR REPLACE FUNCTION public.footballer_same_man_frozen() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM public.freeze_footballer_same_man(TG_ARGV[0], CASE WHEN TG_ARGV[0] = 'release' THEN to_jsonb(NEW)->>'id' ELSE to_jsonb(NEW)->>'version' END);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.freeze_footballer_same_man(text, text), public.footballer_same_man_frozen() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.freeze_footballer_same_man(text, text), public.footballer_same_man_frozen() TO service_role;

-- CREATE OR REPLACE, never DROP: dropping a trigger would hold up the servers' reads of the table until the commit.
CREATE OR REPLACE TRIGGER footballer_same_man_frozen AFTER INSERT ON public.wordgame_releases
  FOR EACH ROW EXECUTE FUNCTION public.footballer_same_man_frozen('release');
CREATE OR REPLACE TRIGGER footballer_same_man_frozen AFTER INSERT ON public.wordgame_ru_versions
  FOR EACH ROW EXECUTE FUNCTION public.footballer_same_man_frozen('ru');
CREATE OR REPLACE TRIGGER footballer_same_man_frozen AFTER INSERT ON public.wordgame_el_versions
  FOR EACH ROW EXECUTE FUNCTION public.footballer_same_man_frozen('el');
CREATE OR REPLACE TRIGGER footballer_same_man_frozen AFTER INSERT ON public.wordgame_ar_versions
  FOR EACH ROW EXECUTE FUNCTION public.footballer_same_man_frozen('ar');

SELECT public.freeze_footballer_same_man('release', id) FROM public.wordgame_releases;
SELECT public.freeze_footballer_same_man('ru', version) FROM public.wordgame_ru_versions;
SELECT public.freeze_footballer_same_man('el', version) FROM public.wordgame_el_versions;
SELECT public.freeze_footballer_same_man('ar', version) FROM public.wordgame_ar_versions;
