-- question_flip_as_read (20261231290400) with the lock everybody takes before a question that has copies in Kick Off: the
-- copies change with their question under it. The other way round, the question first, it and a checker could wait for each
-- other. Nothing else in it changes; old and new servers and the agents' worker call it as before.
CREATE OR REPLACE FUNCTION public.question_flip_as_read(
  p_id uuid, p_updated_at timestamptz, p_payload_at timestamptz, p_status text
) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_payload_at timestamptz;
BEGIN
  IF p_status NOT IN ('published', 'archived') THEN
    RAISE EXCEPTION 'question_flip_as_read: status % is not one of published, archived', p_status;
  END IF;
  -- Whether it has copies is not asked: who may write questions need not be able to read the pool.
  PERFORM pg_advisory_xact_lock(hashtext('zone_match:publish'));
  PERFORM 1 FROM public.questions WHERE id = p_id AND status = 'draft' AND updated_at = p_updated_at FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT updated_at INTO v_payload_at FROM public.question_payloads WHERE question_id = p_id FOR SHARE;
  IF v_payload_at IS DISTINCT FROM p_payload_at THEN RETURN false; END IF;
  UPDATE public.questions SET status = p_status WHERE id = p_id;
  RETURN true;
END $$;
