-- A desk question in a player's daily Money Drop: when its country is switched on, a person has called it good, and this
-- player never had it. How many of a day's questions may be the country's own is local-content.places.money-drop, 0 until HQ
-- sets it. All of it is looked at here, in one step: a server with an old picture of the switches can deal nothing.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Each question once in a player's life. No key to public.users, so that this locks no live table.
CREATE TABLE harness.local_desk_served (
  user_id uuid NOT NULL,
  question_id uuid NOT NULL REFERENCES harness.local_desk_questions (id),
  day date NOT NULL,
  PRIMARY KEY (user_id, question_id)
);
ALTER TABLE harness.local_desk_served ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.local_desk_served FROM PUBLIC, anon, authenticated;
GRANT ALL ON harness.local_desk_served TO service_role;

-- What this player gets today beside the world's questions, written down as theirs. A hard one only every third day.
CREATE FUNCTION harness.local_desk_draw(p_user uuid, p_market text) RETURNS TABLE (id uuid, difficulty text, prompt jsonb, options jsonb)
LANGUAGE plpgsql SET search_path = '' AS $$
#variable_conflict use_column
DECLARE
  v_day date := (now() AT TIME ZONE 'UTC')::date;
  v_places integer;
BEGIN
  IF NOT harness.local_country_on(p_market) THEN RETURN; END IF;
  SELECT CASE WHEN jsonb_typeof(value) = 'number' THEN least(5, floor((value #>> '{}')::numeric))::integer END INTO v_places FROM harness.policies WHERE key = 'local-content.places.money-drop';
  IF coalesce(v_places, 0) < 1 THEN RETURN; END IF;
  -- Two tabs of one player: the second sees what the first took.
  PERFORM pg_advisory_xact_lock(hashtextextended('local-desk-draw:' || p_user, 0));
  v_places := v_places - (SELECT count(*) FROM harness.local_desk_served s WHERE s.user_id = p_user AND s.day = v_day);
  IF v_places < 1 THEN RETURN; END IF;
  RETURN QUERY
  WITH mine AS (
    SELECT q.id FROM harness.local_desk_questions q JOIN harness.local_desk_cards c ON c.question_id = q.id AND c.market = q.country AND c.out_at IS NULL
     WHERE q.country = p_market AND q.game = 'moneyDrop' AND q.state = 'ready' AND (q.difficulty <> 'hard' OR (v_day - date '2026-01-01') % 3 = 0)
       AND EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = 'local-moneyDrop' AND m.shelf = 'home:' || q.country AND m.item_id = q.id::text AND m.mark = 'good')
       AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = 'local-moneyDrop' AND m.shelf = 'home:' || q.country AND m.item_id = q.id::text AND m.mark <> 'good')
       AND NOT EXISTS (SELECT 1 FROM harness.local_desk_served s WHERE s.user_id = p_user AND s.question_id = q.id)
     ORDER BY random() LIMIT v_places
  ), taken AS (
    INSERT INTO harness.local_desk_served (user_id, question_id, day) SELECT p_user, mine.id, v_day FROM mine RETURNING question_id)
  SELECT q.id, q.difficulty, q.prompt, q.options FROM taken t JOIN harness.local_desk_questions q ON q.id = t.question_id;
END $$;
REVOKE ALL ON FUNCTION harness.local_desk_draw(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION harness.local_desk_draw(uuid, text) TO service_role;
