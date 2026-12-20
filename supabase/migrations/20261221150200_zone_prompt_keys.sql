-- Every language's wording key of a Kick Off prompt (zone_prompt_key of each), for the one index that tells shows and
-- the Weekend League whether Kick Off already asks a question in the same words in any language (content-checks.ts
-- inKickOffPool). A function of its own so the index after it can be built without blocking the pool.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE OR REPLACE FUNCTION public.zone_prompt_keys(p jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT coalesce(array_agg(DISTINCT k) FILTER (WHERE k <> ''), '{}'::text[])
    FROM (SELECT public.zone_prompt_key(e.value) AS k
            FROM jsonb_each_text(CASE WHEN jsonb_typeof(p) = 'object' THEN p ELSE '{}'::jsonb END) AS e(key, value)) x
$$;
