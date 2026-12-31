-- Undoes 20261231390400_open_by_the_checks.sql, before the rollback of 20261231390300. First every gate back to
-- 'wait_for_good' (the owner alone): without this, 'spot_check' opens a question whose text was changed after its checks.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
CREATE OR REPLACE FUNCTION harness.local_item_open(p_game text, p_country text, p_question uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH there AS (
    SELECT EXISTS (SELECT 1 FROM public.daily_home_items h JOIN public.questions q ON q.id = h.question_id
                    WHERE h.challenge_type = p_game AND h.market = p_country AND h.question_id = p_question AND h.ready_at IS NOT NULL AND h.out_at IS NULL
                      AND q.status = 'published' AND (q.visibility = 'local' OR (q.visibility = 'public' AND q.ranked_eligible)))
        -- On the desk's own shelf, and only there. One that went into the bank is closed here for good, also when it is deleted there.
        OR EXISTS (SELECT 1 FROM harness.local_desk_questions d JOIN harness.local_desk_cards c ON c.question_id = d.id AND c.market = d.country AND c.challenge_type = d.game AND c.out_at IS NULL
                    WHERE d.id = p_question AND d.game = p_game AND d.country = p_country AND d.state = 'ready' AND d.bank_question_id IS NULL) AS yes),
  word AS (
    SELECT (SELECT m.mark FROM harness.content_marks m WHERE m.game = 'local-' || p_game AND m.shelf = 'home:' || p_country AND m.item_id = p_question::text
               AND (m.mark <> 'good' OR m.text_seen = harness.local_text_now(p_question)) ORDER BY m.marked_at DESC, m.mark LIMIT 1) AS last)
  SELECT there.yes AND CASE harness.local_gate(p_country)
           WHEN 'spot_check' THEN coalesce(word.last, 'good') = 'good' AND NOT harness.question_in_doubt(p_question)
           ELSE coalesce(word.last, '') = 'good' END
    FROM there, word
$$;
DROP TRIGGER home_item_as_checked ON public.daily_home_items;
DROP FUNCTION harness.home_item_as_checked();
ALTER TABLE public.daily_home_items DROP COLUMN checked_version;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231390400';
  END IF;
END $$;
COMMIT;
