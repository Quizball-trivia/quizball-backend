-- Undoes 20261231330000_question_flip_lock.sql: the function as 20261231290400 made it. The servers may stay.
BEGIN;
SET LOCAL lock_timeout = '5s';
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
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231330000';
  END IF;
END $$;
COMMIT;
