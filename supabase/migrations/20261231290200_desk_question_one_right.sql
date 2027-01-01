-- A question of the local desk becomes ready, and with that a card and something a player can get, only with exactly one right
-- option. Our own code writes no other; until now the database would have taken one.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION harness.local_desk_one_right(p_options jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT coalesce((SELECT count(*) = 1 FROM jsonb_array_elements(CASE jsonb_typeof(p_options) WHEN 'array' THEN p_options ELSE '[]' END) AS o WHERE o -> 'is_correct' = 'true'::jsonb), false)
$$;
REVOKE ALL ON FUNCTION harness.local_desk_one_right(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION harness.local_desk_one_right(jsonb) TO service_role;

-- NOT VALID: what is there is not looked at, so this cannot fail on it. Whatever is written from now on is.
ALTER TABLE harness.local_desk_questions
  ADD CONSTRAINT local_desk_questions_one_right CHECK (state <> 'ready' OR harness.local_desk_one_right(options)) NOT VALID;

DO $$
DECLARE
  v_wrong integer := (SELECT count(*) FROM harness.local_desk_questions WHERE state = 'ready' AND NOT harness.local_desk_one_right(options));
BEGIN
  IF v_wrong = 0 THEN
    ALTER TABLE harness.local_desk_questions VALIDATE CONSTRAINT local_desk_questions_one_right;
  ELSE
    RAISE WARNING '% ready question(s) of the local desk have not exactly one right option; they stay as they are', v_wrong;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
