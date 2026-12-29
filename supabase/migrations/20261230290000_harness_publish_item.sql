-- A finished question goes into the game in one step: the row, its answers and the item's move, or nothing at all. The
-- worker wrote them one after the other, so a question it had read minutes ago could become public after somebody had
-- moved it on. Returns no row when the item is no longer the one the worker read: then nothing was written.
CREATE FUNCTION harness.publish_item(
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
REVOKE ALL ON FUNCTION harness.publish_item(uuid, integer, text, jsonb, jsonb, jsonb, uuid) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION harness.publish_item(uuid, integer, text, jsonb, jsonb, jsonb, uuid) TO service_role;
  END IF;
END $$;
