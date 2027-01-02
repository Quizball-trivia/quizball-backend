-- The refill orders only what a job makes, says how many soft and hard ones are lacking, and takes no drafts for an order that is too
-- old or while HQ is paused.
SET LOCAL lock_timeout = '3s';

-- Of the drafts up to the floor: how many may not be hard, and how many may be.
ALTER TABLE harness.refill_orders ADD COLUMN soft integer NOT NULL DEFAULT 0 CHECK (soft >= 0), ADD COLUMN hard integer NOT NULL DEFAULT 0 CHECK (hard >= 0);
ALTER TABLE harness.local_desk_summaries ADD COLUMN days_soft integer, ADD COLUMN days_hard integer;

INSERT INTO harness.policies (key, value, note) VALUES
  ('local-content.refill.games', '["careerPath"]', 'The games HQ orders for by itself: only those a job brings drafts for.')
ON CONFLICT (key) DO NOTHING;

-- Nobody makes line-ups yet: an order for them only holds places of the night.
UPDATE harness.refill_orders SET state = 'cancelled', reason = 'No job makes this game yet', closed_at = now() WHERE state = 'open' AND game <> 'careerPath';

CREATE OR REPLACE FUNCTION harness.refill_hand_in(p_order uuid, p_items jsonb, p_reason text DEFAULT '', p_more integer DEFAULT 0) RETURNS integer
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  o harness.refill_orders;
  v_type text;
  v_category uuid;
  v_count integer := jsonb_array_length(coalesce(p_items, '[]'::jsonb));
BEGIN
  SELECT * INTO o FROM harness.refill_orders WHERE id = p_order FOR UPDATE;
  IF o.id IS NULL THEN RAISE EXCEPTION 'No such order'; END IF;
  IF o.state <> 'open' THEN RAISE EXCEPTION 'This order is closed already'; END IF;
  IF o.created_at < now() - interval '3 days' THEN RAISE EXCEPTION 'This order is too old'; END IF;
  IF coalesce((SELECT paused FROM harness.settings WHERE id), true) THEN RAISE EXCEPTION 'HQ is paused'; END IF;
  IF NOT EXISTS (SELECT 1 FROM harness.policies WHERE key = 'local-content.refill.on' AND value = 'true'::jsonb) THEN RAISE EXCEPTION 'The refill is switched off'; END IF;
  IF v_count = 0 THEN
    UPDATE harness.refill_orders SET state = 'nothing', reason = left(btrim(p_reason), 400), rest_days = 30, closed_at = now() WHERE id = o.id;
    INSERT INTO harness.events (type, level, message) VALUES ('local_refill', 'info', left(format('Nothing new for %s in %s: %s', CASE o.game WHEN 'careerPath' THEN 'Career Path' ELSE 'Missing XI' END, upper(o.market), btrim(p_reason)), 1000));
    RETURN 0;
  END IF;
  IF v_count > o.wanted THEN RAISE EXCEPTION 'Ordered were %, handed in %', o.wanted, v_count; END IF;
  v_type := CASE o.game WHEN 'careerPath' THEN 'career_path' ELSE 'missing_xi' END;
  SELECT id INTO v_category FROM public.categories WHERE slug = 'local-football-' || o.market AND market_only;
  IF v_category IS NULL THEN RAISE EXCEPTION 'This country has no place for its questions'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) i WHERE i -> 'payload' ->> 'type' IS DISTINCT FROM v_type) THEN RAISE EXCEPTION 'Another kind of question than was ordered'; END IF;
  INSERT INTO public.questions (id, category_id, type, difficulty, status, prompt, visibility, ranked_eligible)
  SELECT (i ->> 'id')::uuid, v_category, v_type, i ->> 'difficulty', 'draft', i -> 'prompt', 'local', false FROM jsonb_array_elements(p_items) i;
  INSERT INTO public.question_payloads (question_id, payload) SELECT (i ->> 'id')::uuid, i -> 'payload' FROM jsonb_array_elements(p_items) i;
  INSERT INTO harness.refill_items (question_id, order_id, why, quote, source_title, source_url)
  SELECT (i ->> 'id')::uuid, o.id, i ->> 'why', i ->> 'quote', i ->> 'source_title', coalesce(i ->> 'source_url', '') FROM jsonb_array_elements(p_items) i;
  UPDATE harness.refill_orders SET state = 'filled', more = greatest(0, coalesce(p_more, 0)), closed_at = now() WHERE id = o.id;
  RETURN v_count;
END $$;
