-- What the question agents write for. Until now harness.classic_health looked at the old ranked game: how often each
-- category was shown there in 30 days. That game is only in the old phone app now, so the agents were told almost
-- nothing was missing while Kick Off's categories hold 40 to 80 questions each.
--
-- Off until a founder switches classic.kick_off.on in HQ. Off, or without the row, the function answers exactly as
-- before. Its shape does not change, so the agents need no new version.
INSERT INTO harness.policies (key, value, note) VALUES
  ('classic.kick_off.on', 'false', 'The question agents write what Kick Off is short of, instead of what the old ranked game showed most.'),
  ('classic.kick_off.target', '120', 'Kick Off: four-option questions every category should have.'),
  ('classic.kick_off.per_day', '60', 'Kick Off: new questions the agents may write in one day (Georgian days).'),
  ('classic.kick_off.next', '[]', 'Kick Off: slugs of bank categories to prepare. They are filled to 60; a person then loads them into the game.')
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

-- The categories the agents fill before the others: those the team boosted.
CREATE OR REPLACE FUNCTION harness.kick_off_first() RETURNS SETOF uuid
LANGUAGE sql STABLE
SET search_path = public, harness, pg_temp
AS $$ SELECT s.category_id FROM harness.steering s WHERE s.priority = 'boost' $$;

-- Kick Off's own shelves: what players can get there now, what is good enough and waits to get in, what is being made.
-- `shortage` is what may be ordered now, not the whole gap (that is needed - pool - in_pipeline): the day's number is
-- shared out: the categories to fill first (kick_off_first), then the emptiest.
CREATE OR REPLACE FUNCTION harness.kick_off_health(p_target integer, p_per_day integer, p_next text[])
RETURNS TABLE (
  category_id uuid, slug text, views_30d bigint, pool bigint, in_pipeline bigint, needed bigint, shortage bigint,
  pool_easy bigint, pool_medium bigint, pool_hard bigint, pipe_easy bigint, pipe_medium bigint, pipe_hard bigint
)
LANGUAGE sql
STABLE
SET search_path = public, harness, pg_temp
AS $$
  WITH shelf AS (
    -- Not live yet: one the daily check is still to answer for (content_pending).
    SELECT (rp.payload->'category'->>'id')::uuid AS category_id, rp.difficulty, rp.enabled AS live
      FROM public.room_pool rp
     WHERE rp.game = 'zone_match' AND rp.tags @> ARRAY['mcq']::text[]
       AND (rp.enabled OR EXISTS (SELECT 1 FROM public.content_pending w WHERE w.game = rp.game AND w.item_id = rp.item_id))
       AND rp.payload->'category'->>'id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  ), wanted AS (
    SELECT DISTINCT s.category_id, p_target AS n FROM shelf s WHERE s.live
    UNION ALL
    SELECT c.id, least(p_target, 60) FROM public.categories c
     WHERE c.slug = ANY(p_next) AND NOT EXISTS (SELECT 1 FROM shelf s WHERE s.live AND s.category_id = c.id)
  ), bank AS (
    -- What a ranked game may ask at all (rankedBankSql in room.repo.ts).
    SELECT q.id, q.category_id, q.difficulty, 'zq-' || left(encode(sha256(convert_to(q.id::text, 'UTF8')), 'hex'), 16) AS item_id
      FROM public.questions q JOIN public.question_payloads qp ON qp.question_id = q.id
     WHERE q.type = 'mcq_single' AND q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible
       AND NOT (qp.payload ? 'image') AND left(md5(q.id::text), 1) NOT IN ('0', '1', '2', '3')
       AND q.category_id IN (SELECT w.category_id FROM wanted w)
  ), ruled AS MATERIALIZED (
    SELECT DISTINCT i.question_id FROM harness.items i
      JOIN harness.contracts k ON k.mode = i.mode AND k.version = i.contract_version AND k.body @> '{"bar": 1}'::jsonb
     WHERE i.stage = 'live' AND i.question_id IS NOT NULL
  ), judged AS MATERIALIZED (
    SELECT j.item_id, j.verdict FROM public.content_quality j WHERE j.game = 'zone_match'
  ), out_of_it AS MATERIALIZED (
    -- In the game already; or turned down by a checker, or asked by the daily check before: it will not get in.
    SELECT rp.item_id FROM public.room_pool rp WHERE rp.game = 'zone_match'
    UNION
    SELECT k.item_id FROM public.content_checks k WHERE k.game = 'zone_match' AND (k.checker IN ('codex', 'claude') OR k.verdict NOT IN ('ok', 'unsure'))
  ), waiting AS (
    -- Called good by the quality judge, or written under the editors' rules and not judged otherwise.
    SELECT b.category_id, b.difficulty FROM bank b
      LEFT JOIN judged j ON j.item_id = b.item_id LEFT JOIN ruled r ON r.question_id = b.id LEFT JOIN out_of_it x ON x.item_id = b.item_id
     WHERE x.item_id IS NULL AND coalesce(j.verdict = 'good', r.question_id IS NOT NULL)
  ), pool AS (
    SELECT s.category_id, count(*) AS n,
           count(*) FILTER (WHERE s.difficulty = 'easy') AS e,
           count(*) FILTER (WHERE s.difficulty = 'medium') AS m,
           count(*) FILTER (WHERE s.difficulty = 'hard') AS h
      FROM (SELECT f.category_id, f.difficulty FROM shelf f UNION ALL SELECT * FROM waiting) s GROUP BY 1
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
    SELECT b.category_id, sum(b.count) AS n, count(*) AS briefs FROM harness.briefs b WHERE b.mode = 'classic' AND b.status = 'open' GROUP BY 1
  ), failed AS (
    -- What was asked for in the last seven days and what came to nothing: questions turned down, and orders given up.
    SELECT t.category_id, sum(t.bad) AS n, sum(t.asked) AS asked FROM (
      SELECT i.category_id, count(*) FILTER (WHERE i.stage IN ('rejected', 'escalated')) AS bad, count(*) AS asked FROM harness.items i
       WHERE i.mode = 'classic' AND i.created_at > now() - interval '7 days' GROUP BY 1
      UNION ALL
      SELECT b.category_id, sum(b.count), sum(b.count) FROM harness.briefs b
       WHERE b.mode = 'classic' AND b.status = 'cancelled' AND b.source = 'health' AND b.created_at > now() - interval '7 days'
         AND NOT EXISTS (SELECT 1 FROM harness.items i WHERE i.brief_id = b.id) GROUP BY 1
    ) t GROUP BY 1
  ), orders AS (
    SELECT greatest(1, coalesce((SELECT floor((p.value #>> '{}')::numeric)::int FROM harness.policies p WHERE p.key = 'classic.brief_size' AND jsonb_typeof(p.value) = 'number'), 10)) AS size,
           greatest(1, coalesce((SELECT floor((p.value #>> '{}')::numeric)::int FROM harness.policies p WHERE p.key = 'classic.max_open_briefs_per_category' AND jsonb_typeof(p.value) = 'number'), 2)) AS briefs,
           -- Without the editors' rules in the active contract nothing they write could get in: order nothing.
           CASE WHEN EXISTS (SELECT 1 FROM harness.contracts k WHERE k.mode = 'classic' AND k.active AND k.body @> '{"bar": 1}'::jsonb)
             -- Ordered and not written yet counts too.
             THEN p_per_day - (SELECT count(*) FROM harness.items i WHERE i.mode = 'classic'
                    AND i.created_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') AT TIME ZONE 'Asia/Tbilisi')
                  - (SELECT coalesce(sum(o.n), 0) FROM ordered o)
             ELSE 0 END AS remaining
  ), rows AS (
    SELECT c.id, c.slug, w.n AS needed, coalesce(p.n, 0) AS pool, coalesce(x.n, 0) AS pipe, coalesce(o.n, 0) AS ordered,
           w.n - coalesce(p.n, 0) - coalesce(x.n, 0) - coalesce(o.n, 0) AS gap,
           CASE WHEN coalesce(o.briefs, 0) >= (SELECT r.briefs FROM orders r) THEN 0 ELSE (SELECT r.size * r.briefs FROM orders r) - coalesce(o.n, 0) END AS room,
           coalesce(t.priority, 'normal') AS priority, coalesce(f.n, 0) AS failed, coalesce(f.n >= 10 AND f.n * 2 > f.asked, false) AS failing,
           w.category_id IN (SELECT harness.kick_off_first()) AS first,
           coalesce(p.e, 0) AS pe, coalesce(p.m, 0) AS pm, coalesce(p.h, 0) AS ph, coalesce(x.e, 0) AS xe, coalesce(x.m, 0) AS xm, coalesce(x.h, 0) AS xh
      FROM wanted w
      JOIN public.categories c ON c.id = w.category_id AND c.is_active
      LEFT JOIN pool p ON p.category_id = w.category_id
      LEFT JOIN pipe x ON x.category_id = w.category_id
      LEFT JOIN ordered o ON o.category_id = w.category_id
      LEFT JOIN failed f ON f.category_id = w.category_id
      LEFT JOIN harness.steering t ON t.category_id = w.category_id
  ), wants AS (
    SELECT r.*, CASE WHEN r.priority = 'hold' THEN 0 ELSE greatest(0, least(r.gap, r.room)) END AS want,
           -- One whose questions mostly come to nothing goes last for a week, or it would take every day's number.
           row_number() OVER (ORDER BY r.failing, r.first DESC, r.gap - r.failed DESC, md5(r.id::text || (now() AT TIME ZONE 'Asia/Tbilisi')::date::text)) AS turn
      FROM rows r
  ), shared AS (
    SELECT v.*, greatest(0, least(v.want, (SELECT r.remaining FROM orders r) - coalesce(sum(v.want) OVER (ORDER BY v.turn ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0))) AS share FROM wants v
  )
  -- The worker takes what is ordered off again, so that is added back.
  SELECT s.id, s.slug, 0::bigint, s.pool, s.pipe, s.needed::bigint, CASE WHEN s.share > 0 THEN s.ordered + s.share ELSE 0 END::bigint,
         s.pe, s.pm, s.ph, s.xe, s.xm, s.xh
    FROM shared s
   ORDER BY 7 DESC, s.turn;
$$;

-- An item's id becomes its question's id, and a quarter of all ids (md5 from 0 to 3) belongs to the practice games:
-- those questions never enter a ranked one (rankedBankSql). While the agents write for Kick Off they draw only the others.
CREATE OR REPLACE FUNCTION harness.new_item_id() RETURNS uuid
LANGUAGE plpgsql VOLATILE
SET search_path = harness, pg_temp
AS $$
DECLARE
  v uuid := gen_random_uuid();
BEGIN
  IF EXISTS (SELECT 1 FROM harness.policies p WHERE p.key = 'classic.kick_off.on' AND p.value = 'true'::jsonb) THEN
    WHILE left(md5(v::text), 1) IN ('0', '1', '2', '3') LOOP v := gen_random_uuid(); END LOOP;
  END IF;
  RETURN v;
END;
$$;
ALTER TABLE harness.items ALTER COLUMN id SET DEFAULT harness.new_item_id();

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

REVOKE ALL ON FUNCTION harness.ranked_health(integer), harness.kick_off_health(integer, integer, text[]), harness.classic_health(integer), harness.new_item_id(), harness.kick_off_first() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.ranked_health(integer), harness.kick_off_health(integer, integer, text[]), harness.classic_health(integer), harness.new_item_id(), harness.kick_off_first() TO service_role';
    EXECUTE 'GRANT SELECT ON public.room_pool, public.content_quality, public.content_checks, public.content_pending TO service_role';
  END IF;
END $$;
