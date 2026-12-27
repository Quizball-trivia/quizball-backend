-- Every prompt text a Weekend League question holds, in any language, as the md5 of what zone_prompt_key compares (an
-- index entry has a size limit, a prompt has none that small). Lets a game that
-- deals from the question bank look its few picked questions up by an index instead of reading the whole league table.
-- Lax path: a payload of any shape gives its keys or none and never raises (this runs on every league question insert).
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.wl_prompt_keys(p jsonb) RETURNS text[]
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = ''
AS $$
  SELECT coalesce(array_agg(DISTINCT pg_catalog.md5(x.k)) FILTER (WHERE x.k <> ''), '{}'::text[])
    FROM (SELECT public.zone_prompt_key(v.value #>> '{}') AS k
            FROM pg_catalog.jsonb_path_query(p, '$.**.prompt.*') AS v(value)
           WHERE pg_catalog.jsonb_typeof(v.value) = 'string') x
$$;
