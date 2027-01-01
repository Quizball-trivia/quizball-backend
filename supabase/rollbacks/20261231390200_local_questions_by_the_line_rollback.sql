-- Undoes 20261231390200_local_questions_by_the_line.sql. Set local_desk.orders_on to "off" first, and run this before the
-- rollbacks of the two files before it. What is under way for one country is stopped before the line forgets that it was: it
-- would come out for everybody. The same goes for one that was turned down: "Use it" would bring it back. Questions that are in
-- the bank for good stay there, out of every game, and their cards go.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

UPDATE harness.jobs j SET status = 'cancelled', finished_at = now(), error = 'local orders were taken back', lease_owner = NULL, lease_token = NULL, lease_until = NULL
 WHERE j.status IN ('queued', 'running') AND (j.brief_id IN (SELECT id FROM harness.briefs WHERE local_game IS NOT NULL)
    OR j.item_id IN (SELECT i.id FROM harness.items i JOIN harness.briefs b ON b.id = i.brief_id WHERE b.local_game IS NOT NULL));
-- 'retired' is the one stage nothing leads out of.
UPDATE harness.items SET stage = 'retired', version = version + 1, updated_at = now(), last_issues = '[{"code": "taken-back", "path": "prompt", "message": "local orders were taken back"}]'
 WHERE stage NOT IN ('live', 'resting', 'retired') AND brief_id IN (SELECT id FROM harness.briefs WHERE local_game IS NOT NULL);
UPDATE public.questions SET status = 'archived' WHERE status = 'draft' AND visibility = 'local';
UPDATE harness.briefs SET status = 'cancelled', updated_at = now() WHERE local_game IS NOT NULL AND status = 'open';
UPDATE harness.local_desk_orders SET state = 'cancelled', cancelled_at = coalesce(cancelled_at, now()) WHERE state = 'line';
-- (The cards of the desk's own shelf stay: it stands alone again, 20261231390300.)
DELETE FROM harness.local_desk_cards WHERE question_id IN (SELECT id FROM public.questions WHERE visibility = 'local') AND question_id NOT IN (SELECT id FROM harness.local_desk_questions);
DELETE FROM public.daily_home_items WHERE question_id IN (SELECT id FROM public.questions WHERE visibility = 'local');

CREATE OR REPLACE FUNCTION harness.publish_item(
  p_item uuid,
  p_version integer,
  p_status text,
  p_prompt jsonb,
  p_explanation jsonb,
  p_payload jsonb,
  p_created_by uuid DEFAULT NULL
)
RETURNS SETOF harness.items
LANGUAGE plpgsql
SET search_path = harness, public, pg_temp
AS $$
DECLARE
  it harness.items;
  found text;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('draft', 'published') THEN
    RAISE EXCEPTION 'status must be draft or published' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO it FROM harness.items WHERE id = p_item FOR UPDATE;
  IF it.id IS NULL OR it.stage <> 'approved' OR it.version IS DISTINCT FROM p_version THEN RETURN; END IF;

  -- The question carries its item's id. A draft with that id was left by a release that was cut off, maybe before the item
  -- was written anew: it gets the words that passed the checks. One that is in the game or was taken out stays as it is.
  INSERT INTO public.questions AS q (id, category_id, type, difficulty, status, prompt, explanation, created_by)
  VALUES (it.id, it.category_id, 'mcq_single', it.difficulty, 'draft', p_prompt, p_explanation, p_created_by)
  ON CONFLICT (id) DO UPDATE SET category_id = EXCLUDED.category_id, difficulty = EXCLUDED.difficulty, prompt = EXCLUDED.prompt, explanation = EXCLUDED.explanation
   WHERE q.status = 'draft';
  SELECT status INTO found FROM public.questions WHERE id = it.id FOR UPDATE;
  -- Also when its answers are missing: the words of a question that stays as it is get no answers from here.
  IF found = 'draft' THEN
    INSERT INTO public.question_payloads (question_id, payload) VALUES (it.id, p_payload)
    ON CONFLICT (question_id) DO UPDATE SET payload = EXCLUDED.payload;
  END IF;
  IF p_status = 'published' AND found = 'draft' THEN
    UPDATE public.questions SET status = 'published' WHERE id = it.id;
  END IF;

  RETURN QUERY SELECT * FROM harness.transition(
    it.id, 'approved', it.version,
    -- Taken out by a person: the item is not in the game either.
    CASE WHEN found = 'archived' THEN 'retired' WHEN p_status = 'published' OR found = 'published' THEN 'live' ELSE 'approved' END,
    jsonb_build_object('question_id', it.id));
END;
$$;

CREATE OR REPLACE FUNCTION harness.local_desk_approved(p_question uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM harness.local_desk_questions q JOIN harness.local_desk_cards c ON c.question_id = q.id AND c.market = q.country AND c.out_at IS NULL
                  WHERE q.id = p_question AND q.game = 'moneyDrop' AND q.state = 'ready'
                    AND 'good' = (SELECT m.mark FROM harness.content_marks m WHERE m.game = 'local-moneyDrop' AND m.shelf = 'home:' || q.country AND m.item_id = q.id::text ORDER BY m.marked_at DESC, m.mark LIMIT 1))
$$;
DROP FUNCTION harness.local_item_filed(harness.items, harness.briefs, jsonb, jsonb);
DROP FUNCTION harness.local_item_open(text, text, uuid);
ALTER TABLE harness.local_desk_cards DROP COLUMN text_hash;
ALTER TABLE harness.content_marks DROP COLUMN text_seen;
ALTER TABLE harness.local_desk_questions DROP COLUMN bank_question_id;
DROP FUNCTION harness.local_text_now(uuid), harness.local_seen_hash(jsonb, jsonb), harness.local_card_text(jsonb, jsonb, text), harness.texts_in(jsonb, text, text), harness.text_in(jsonb, text);
DROP FUNCTION harness.question_in_doubt(uuid);
DROP FUNCTION harness.local_gate(text);

ALTER TABLE harness.local_desk_orders
  DROP CONSTRAINT local_desk_orders_state_check,
  ADD CONSTRAINT local_desk_orders_state_check CHECK (state IN ('queued', 'running', 'done', 'failed', 'cancelled'));
UPDATE harness.briefs SET topic = left(topic, 400) WHERE length(topic) > 400;
ALTER TABLE harness.briefs
  DROP CONSTRAINT briefs_local_has_a_country,
  DROP CONSTRAINT briefs_daily_of_a_country,
  DROP COLUMN local_game,
  DROP CONSTRAINT briefs_topic_check,
  ADD CONSTRAINT briefs_topic_check CHECK (length(topic) <= 400);
-- Its place in the bank stays while a question stands in it.
DELETE FROM public.categories c WHERE c.slug LIKE 'local-football-%' AND c.market_only AND NOT EXISTS (SELECT 1 FROM public.questions q WHERE q.category_id = c.id)
   AND NOT EXISTS (SELECT 1 FROM harness.briefs b WHERE b.category_id = c.id) AND NOT EXISTS (SELECT 1 FROM harness.items i WHERE i.category_id = c.id);
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231390200';
  END IF;
END $$;
COMMIT;
NOTIFY pgrst, 'reload schema';
