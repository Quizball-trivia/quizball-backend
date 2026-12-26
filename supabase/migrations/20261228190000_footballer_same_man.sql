-- Footballers a word-game release holds under two ids: which ids are one man. Frozen with every release and every
-- version of its Russian, Greek and Arabic names, in the transaction that writes them, from the links Tic Tac Toe's
-- active answers keep at that moment: every server reads the same map for as long as the release lives, whatever
-- becomes active later. Ids only; the names stay in the release. Newer links come in with a new release or version;
-- for one in use, a migration that takes its map away and freezes it again, so that they arrive with a deploy. Pass Chain's
-- players have no version: their map is frozen here, once.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- One row per frozen map, also for one that joins nobody.
CREATE TABLE IF NOT EXISTS public.footballer_same_man_maps (
  kind text NOT NULL CHECK (kind IN ('release', 'ru', 'el', 'ar', 'pass_chain')),
  version text NOT NULL,
  frozen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, version)
);
CREATE TABLE IF NOT EXISTS public.footballer_same_man (
  kind text NOT NULL,
  version text NOT NULL,
  pid text NOT NULL,
  same_as text NOT NULL CHECK (same_as <> pid),
  PRIMARY KEY (kind, version, pid, same_as),
  FOREIGN KEY (kind, version) REFERENCES public.footballer_same_man_maps (kind, version) ON DELETE CASCADE
);
ALTER TABLE public.footballer_same_man_maps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.footballer_same_man ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.footballer_same_man_maps, public.footballer_same_man FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.footballer_same_man_maps, public.footballer_same_man TO service_role;

-- A release id is a record's own id, or its Wikidata number for a footballer who had no record. The number written on a
-- legend's card is not checked, so it links nobody. Nor does a link between men born years apart, and where the record
-- that stays has no birthday, all who go to it must have been born together.
-- A version that has its map keeps it: links of two moments are never mixed.
CREATE OR REPLACE FUNCTION public.freeze_footballer_same_man(of_kind text, of_version text) RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  INSERT INTO public.footballer_same_man_maps (kind, version) VALUES (of_kind, of_version) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO public.footballer_same_man (kind, version, pid, same_as)
  SELECT DISTINCT of_kind, of_version, link.s_id, other.id
    FROM (
      SELECT s.id::text AS s_id, c.id::text AS c_id,
             CASE WHEN s.transfermarkt_id LIKE 'legend:%' THEN NULL ELSE 'wd:' || s.wikidata_id END AS s_wd,
             CASE WHEN c.transfermarkt_id LIKE 'legend:%' THEN NULL ELSE 'wd:' || c.wikidata_id END AS c_wd,
             extract(year FROM s.date_of_birth) AS s_born, extract(year FROM c.date_of_birth) AS c_born,
             min(extract(year FROM s.date_of_birth)) OVER same AS first_born, max(extract(year FROM s.date_of_birth)) OVER same AS last_born
        FROM public.football_grid_judge_player_identities i
        JOIN public.football_grid_judge_versions v ON v.id = i.judge_version_id AND v.status = 'active'
        JOIN public.football_players s ON s.id = i.stub_player_id
        JOIN public.football_players c ON c.id = i.canonical_player_id
      WINDOW same AS (PARTITION BY c.id)
    ) link
   CROSS JOIN LATERAL unnest(ARRAY[link.c_id, link.s_wd, link.c_wd]) AS other(id)
   WHERE other.id <> link.s_id
     AND CASE WHEN link.c_born IS NULL THEN coalesce(link.last_born - link.first_born, 0) <= 1
              ELSE link.s_born IS NULL OR abs(link.s_born - link.c_born) <= 1 END;
END $$;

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
SELECT public.freeze_footballer_same_man('pass_chain', 'pool');
