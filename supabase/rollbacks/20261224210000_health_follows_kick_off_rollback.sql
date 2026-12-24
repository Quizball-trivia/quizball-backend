-- Undo of 20261224210000_health_follows_kick_off: the question agents look at the old ranked game again.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE OR REPLACE FUNCTION harness.classic_health(p_cap integer DEFAULT 100)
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
ALTER TABLE harness.items ALTER COLUMN id SET DEFAULT gen_random_uuid();
DROP FUNCTION IF EXISTS harness.new_item_id();
DROP FUNCTION IF EXISTS harness.kick_off_health(integer, integer, text[]);
DROP FUNCTION IF EXISTS harness.kick_off_first();
DROP FUNCTION IF EXISTS harness.ranked_health(integer);
DELETE FROM harness.policies WHERE key IN ('classic.kick_off.on', 'classic.kick_off.target', 'classic.kick_off.per_day', 'classic.kick_off.next');
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261224210000';
  END IF;
END $$;
COMMIT;
