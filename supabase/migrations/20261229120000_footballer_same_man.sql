-- Footballers the name games know under two ids: which ids are one man. One frozen list for every release, every version of
-- the Russian, Greek and Arabic names and Pass Chain, written here from the links Tic Tac Toe's active answers keep today:
-- a name read in one list and a repeat looked up in another always mean the same man, whatever becomes active later. A
-- server reads the version its code names (footballers.same-man.ts); newer links come as a new version, with a deploy.
-- Ids only. Nothing on the tables the games read is touched, here or in the rollback.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.footballer_same_man_maps (
  version integer PRIMARY KEY CHECK (version > 0),
  frozen_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.footballer_same_man (
  version integer NOT NULL REFERENCES public.footballer_same_man_maps (version) ON DELETE CASCADE,
  pid text NOT NULL,
  same_as text NOT NULL CHECK (same_as <> pid),
  PRIMARY KEY (version, pid, same_as)
);
ALTER TABLE public.footballer_same_man_maps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.footballer_same_man ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.footballer_same_man_maps, public.footballer_same_man FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.footballer_same_man_maps, public.footballer_same_man TO service_role;

-- A release id is a record's own id, or its Wikidata number for a footballer who had no record. The number written on a
-- legend's card is not checked, so it links nobody. Nor does a link between men born years apart, and where the record
-- that stays has no birthday, all who go to it must have been born together.
-- A version that is written stays as it is: links of two moments are never mixed.
CREATE OR REPLACE FUNCTION public.freeze_footballer_same_man(of_version integer) RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  INSERT INTO public.footballer_same_man_maps (version) VALUES (of_version) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO public.footballer_same_man (version, pid, same_as)
  SELECT DISTINCT of_version, link.s_id, other.id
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
REVOKE ALL ON FUNCTION public.freeze_footballer_same_man(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.freeze_footballer_same_man(integer) TO service_role;

SELECT public.freeze_footballer_same_man(1);
