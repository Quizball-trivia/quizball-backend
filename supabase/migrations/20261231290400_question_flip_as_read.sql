-- The agents check a draft and then change its status. Both in one step here: only the question and the payload that were
-- checked (their versions) change status. The payload has a version of its own, since not every writer moves the question's;
-- its row is held for the length of this one statement, so an edit comes either before (then nothing changes) or after.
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
  PERFORM 1 FROM public.questions WHERE id = p_id AND status = 'draft' AND updated_at = p_updated_at FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT updated_at INTO v_payload_at FROM public.question_payloads WHERE question_id = p_id FOR SHARE;
  IF v_payload_at IS DISTINCT FROM p_payload_at THEN RETURN false; END IF;
  UPDATE public.questions SET status = p_status WHERE id = p_id;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.question_flip_as_read(uuid, timestamptz, timestamptz, text) FROM PUBLIC;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.question_flip_as_read(uuid, timestamptz, timestamptz, text) FROM %I', r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.question_flip_as_read(uuid, timestamptz, timestamptz, text) TO service_role;
  END IF;
END $$;
