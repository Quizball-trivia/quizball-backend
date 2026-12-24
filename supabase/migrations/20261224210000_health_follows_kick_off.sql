-- What the question agents write for. Until now harness.classic_health looked at the old ranked game: how often each
-- category was shown there in 30 days. That game is only in the old phone app now, so the agents were told almost
-- nothing was missing while Kick Off's categories hold 40 to 80 questions each.
--
-- Off until a founder switches classic.kick_off.on in HQ. Off, or without the row, the function answers exactly as
-- before. Its shape does not change, so the agents need no new version.
INSERT INTO harness.policies (key, value, note) VALUES
  ('classic.kick_off.on', 'false', 'The question agents write what Kick Off is short of, instead of what the old ranked game showed most.'),
  ('classic.kick_off.target', '120', 'Kick Off: four-option questions every category should have.'),
  ('classic.kick_off.per_day', '60', 'Kick Off: new questions the agents may write in one day (Georgian days). Past it nothing is short until tomorrow.'),
  ('classic.kick_off.next', '[]', 'Kick Off: slugs of bank categories that should get in. They are filled to 60, the number a category needs to open.')
ON CONFLICT (key) DO NOTHING;

-- The old rule, word for word as it was (20261125160000).
CREATE OR REPLACE FUNCTION harness.ranked_health(p_cap integer DEFAULT 100)
RETURNS TABLE (
  category_id uuid, slug text, views_30d bigint, pool bigint, in_pipeline bigint, needed bigint, shortage bigint,
  pool_easy bigint, pool_medium bigint, pool_hard bigint, pipe_easy bigint, pipe_medium bigint, pipe_hard bigint
)
LANGUAGE sql
STABLE
SET search_path = public, harness, pg_temp
AS $$
  WITH views AS (
    SELECT mq.category_id, count(*) AS v
      FROM public.match_questions mq
      JOIN public.matches m ON m.id = mq.match_id
      JOIN public.questions q ON q.id = mq.question_id
     WHERE m.mode = 'ranked' AND NOT coalesce(m.is_dev, false)
       AND q.type = 'mcq_single'
       AND mq.shown_at IS NOT NULL
       AND mq.shown_at > now() - interval '30 days'
     GROUP BY 1
  ), pool AS (
    SELECT q.category_id, count(*) AS n,
           count(*) FILTER (WHERE q.difficulty = 'easy') AS e,
           count(*) FILTER (WHERE q.difficulty = 'medium') AS m,
           count(*) FILTER (WHERE q.difficulty = 'hard') AS h
      FROM public.questions q
     WHERE q.status = 'published' AND q.visibility = 'public'
       AND q.ranked_eligible AND q.type = 'mcq_single'
     GROUP BY 1
  ), pipe AS (
    SELECT i.category_id, count(*) AS n,
           count(*) FILTER (WHERE i.difficulty = 'easy') AS e,
           count(*) FILTER (WHERE i.difficulty = 'medium') AS m,
           count(*) FILTER (WHERE i.difficulty = 'hard') AS h
      FROM harness.items i
      LEFT JOIN public.questions pq ON pq.id = i.question_id
     WHERE i.mode = 'classic'
       AND i.stage IN ('draft', 'validated', 'verified', 'localized', 'approved')
       AND (pq.id IS NULL OR pq.status = 'draft')
       AND NOT (i.released_at IS NOT NULL AND i.question_id IS NULL)
     GROUP BY 1
  )
  SELECT c.id, c.slug, v.v, coalesce(p.n, 0), coalesce(x.n, 0),
         ceil(v.v::numeric / greatest(p_cap, 1))::bigint,
         greatest(ceil(v.v::numeric / greatest(p_cap, 1))::bigint - coalesce(p.n, 0) - coalesce(x.n, 0), 0),
         coalesce(p.e, 0), coalesce(p.m, 0), coalesce(p.h, 0), coalesce(x.e, 0), coalesce(x.m, 0), coalesce(x.h, 0)
    FROM views v
    JOIN public.categories c ON c.id = v.category_id AND c.is_active
    LEFT JOIN pool p ON p.category_id = v.category_id
    LEFT JOIN pipe x ON x.category_id = v.category_id
   ORDER BY 7 DESC, 3 DESC;
$$;

-- Kick Off's own shelves: what players can get there now, what is good enough and waits to get in, what is being made.
CREATE OR REPLACE FUNCTION harness.kick_off_health(p_target integer, p_per_day integer, p_next text[])
RETURNS TABLE (
  category_id uuid, slug text, views_30d bigint, pool bigint, in_pipeline bigint, needed bigint, shortage bigint,
  pool_easy bigint, pool_medium bigint, pool_hard bigint, pipe_easy bigint, pipe_medium bigint, pipe_hard bigint
)
LANGUAGE sql
STABLE
SET search_path = public, harness, pg_temp
AS $$
  WITH live AS (
    SELECT (rp.payload->'category'->>'id')::uuid AS category_id, rp.difficulty
      FROM public.room_pool rp
     WHERE rp.game = 'zone_match' AND rp.enabled AND rp.tags @> ARRAY['mcq']::text[]
       AND rp.payload->'category'->>'id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  ), wanted AS (
    SELECT DISTINCT l.category_id, p_target AS n FROM live l
    UNION ALL
    -- Being prepared: 60 is what Kick Off needs to open a category.
    SELECT c.id, least(p_target, 60) FROM public.categories c
     WHERE c.slug = ANY(p_next) AND NOT EXISTS (SELECT 1 FROM live l WHERE l.category_id = c.id)
  ), made AS (
    -- Written by the agents under the editors' rules, or called good by the quality judge.
    SELECT q.id, q.category_id, q.difficulty
      FROM public.questions q
     WHERE q.type = 'mcq_single' AND q.status = 'published' AND q.category_id IN (SELECT w.category_id FROM wanted w)
       AND (EXISTS (SELECT 1 FROM harness.items i JOIN harness.contracts k ON k.mode = i.mode AND k.version = i.contract_version AND k.body @> '{"bar": 1}'::jsonb
                     WHERE i.question_id = q.id AND i.stage = 'live')
         OR EXISTS (SELECT 1 FROM public.content_quality j WHERE j.game = 'zone_match' AND j.verdict = 'good'
                     AND j.item_id = 'zq-' || left(encode(sha256(convert_to(q.id::text, 'UTF8')), 'hex'), 16)))
  ), waiting AS (
    SELECT m.category_id, m.difficulty FROM made m
     WHERE NOT EXISTS (SELECT 1 FROM public.room_pool rp WHERE rp.game = 'zone_match' AND rp.item_id = 'zq-' || left(encode(sha256(convert_to(m.id::text, 'UTF8')), 'hex'), 16))
       -- Turned down by a checker: it will not get in.
       AND NOT EXISTS (SELECT 1 FROM public.content_checks k WHERE k.game = 'zone_match' AND k.verdict NOT IN ('ok', 'unsure')
                        AND k.item_id = 'zq-' || left(encode(sha256(convert_to(m.id::text, 'UTF8')), 'hex'), 16))
  ), pool AS (
    SELECT s.category_id, count(*) AS n,
           count(*) FILTER (WHERE s.difficulty = 'easy') AS e,
           count(*) FILTER (WHERE s.difficulty = 'medium') AS m,
           count(*) FILTER (WHERE s.difficulty = 'hard') AS h
      FROM (SELECT * FROM live UNION ALL SELECT * FROM waiting) s GROUP BY 1
  ), pipe AS (
    SELECT i.category_id, count(*) AS n,
           count(*) FILTER (WHERE i.difficulty = 'easy') AS e,
           count(*) FILTER (WHERE i.difficulty = 'medium') AS m,
           count(*) FILTER (WHERE i.difficulty = 'hard') AS h
      FROM harness.items i
      LEFT JOIN public.questions pq ON pq.id = i.question_id
     WHERE i.mode = 'classic'
       AND i.stage IN ('draft', 'validated', 'verified', 'localized', 'approved')
       AND (pq.id IS NULL OR pq.status = 'draft')
       AND NOT (i.released_at IS NOT NULL AND i.question_id IS NULL)
     GROUP BY 1
  ), ordered AS (
    SELECT b.category_id, sum(b.count) AS n FROM harness.briefs b WHERE b.mode = 'classic' AND b.status = 'open' GROUP BY 1
  ), today AS (
    -- Ordered and not written yet counts too, or one check could order far past the day's number.
    SELECT p_per_day - (SELECT count(*) FROM harness.items i WHERE i.mode = 'classic'
               AND i.created_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') AT TIME ZONE 'Asia/Tbilisi')
         - (SELECT coalesce(sum(o.n), 0) FROM ordered o) AS remaining
  ), rows AS (
    SELECT c.id, c.slug, w.n AS needed, coalesce(p.n, 0) AS pool, coalesce(x.n, 0) AS pipe,
           greatest(w.n - coalesce(p.n, 0) - coalesce(x.n, 0), 0) AS short,
           -- The emptiest first. What is ordered already counts as filled here, so the turn goes on to the next one.
           row_number() OVER (ORDER BY w.n - coalesce(p.n, 0) - coalesce(x.n, 0) - coalesce(o.n, 0) DESC, md5(c.id::text || current_date::text)) AS turn,
           coalesce(p.e, 0) AS pe, coalesce(p.m, 0) AS pm, coalesce(p.h, 0) AS ph, coalesce(x.e, 0) AS xe, coalesce(x.m, 0) AS xm, coalesce(x.h, 0) AS xh
      FROM wanted w
      JOIN public.categories c ON c.id = w.category_id AND c.is_active
      LEFT JOIN pool p ON p.category_id = w.category_id
      LEFT JOIN pipe x ON x.category_id = w.category_id
      LEFT JOIN ordered o ON o.category_id = w.category_id
  )
  SELECT r.id, r.slug, 0::bigint, r.pool, r.pipe, r.needed::bigint,
         -- A category gets two orders of ten at a time: only as many are short as the rest of the day can fill.
         CASE WHEN r.turn <= ceil((SELECT t.remaining FROM today t) / 20.0) THEN r.short ELSE 0 END::bigint,
         r.pe, r.pm, r.ph, r.xe, r.xm, r.xh
    FROM rows r
   ORDER BY 7 DESC, r.turn;
$$;

CREATE OR REPLACE FUNCTION harness.classic_health(p_cap integer DEFAULT 100)
RETURNS TABLE (
  category_id uuid, slug text, views_30d bigint, pool bigint, in_pipeline bigint, needed bigint, shortage bigint,
  pool_easy bigint, pool_medium bigint, pool_hard bigint, pipe_easy bigint, pipe_medium bigint, pipe_hard bigint
)
LANGUAGE plpgsql
STABLE
SET search_path = public, harness, pg_temp
AS $$
DECLARE
  -- A value of the wrong kind counts as not set: a slip in a policy must not stop the agents.
  v jsonb := (SELECT coalesce(jsonb_object_agg(replace(p.key, 'classic.kick_off.', ''), p.value), '{}') FROM harness.policies p WHERE p.key LIKE 'classic.kick\_off.%');
BEGIN
  IF v->'on' = 'true'::jsonb THEN
    RETURN QUERY SELECT * FROM harness.kick_off_health(
      CASE WHEN jsonb_typeof(v->'target') = 'number' THEN least(300, greatest(1, (v->>'target')::numeric))::integer ELSE 120 END,
      CASE WHEN jsonb_typeof(v->'per_day') = 'number' THEN least(500, greatest(0, (v->>'per_day')::numeric))::integer ELSE 60 END,
      ARRAY(SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(v->'next') = 'array' THEN v->'next' ELSE '[]'::jsonb END)));
  ELSE
    RETURN QUERY SELECT * FROM harness.ranked_health(p_cap);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION harness.ranked_health(integer), harness.kick_off_health(integer, integer, text[]), harness.classic_health(integer) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.ranked_health(integer), harness.kick_off_health(integer, integer, text[]), harness.classic_health(integer) TO service_role';
  END IF;
END $$;
