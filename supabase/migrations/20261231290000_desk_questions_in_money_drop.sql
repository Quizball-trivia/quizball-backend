-- A desk question in a player's daily Money Drop: when its country is switched on, a person has called it good, and this
-- player never had it. How many of a day's questions may be the country's own is local-content.places.money-drop, 0 until HQ
-- sets it. All of it is looked at here, in one step: a server with an old picture of the switches can deal nothing.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Each question once in a player's life. No key to public.users, so that this locks no live table.
-- It outlives the rollback of this step: a question never comes twice, also when the step is taken back and put in again.
CREATE TABLE IF NOT EXISTS harness.local_desk_served (
  user_id uuid NOT NULL,
  question_id uuid NOT NULL REFERENCES harness.local_desk_questions (id),
  day date NOT NULL,
  PRIMARY KEY (user_id, question_id)
);
ALTER TABLE harness.local_desk_served ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.local_desk_served FROM PUBLIC, anon, authenticated;
GRANT ALL ON harness.local_desk_served TO service_role;

CREATE FUNCTION harness.local_country_on(p_country text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT count(*) = 2 FROM harness.policies WHERE key IN ('local-content.on', 'local-content.market.' || p_country || '.on') AND value = 'true'::jsonb
$$;

-- A desk country is one country of players. Not the markets of public.markets: there Germany has Austria with it, and the
-- Netherlands Belgium. Any other country has none.
CREATE FUNCTION harness.local_desk_country(p_code text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE upper(btrim(p_code)) WHEN 'GE' THEN 'ge' WHEN 'TR' THEN 'tr' WHEN 'GB' THEN 'uk' WHEN 'DE' THEN 'de' WHEN 'ES' THEN 'es' WHEN 'IT' THEN 'it' WHEN 'FR' THEN 'fr'
    WHEN 'BR' THEN 'br' WHEN 'PT' THEN 'pt' WHEN 'AR' THEN 'ar' WHEN 'NL' THEN 'nl' END
$$;

-- How many of a day's questions may be the country's own; 0 is off.
CREATE FUNCTION harness.local_desk_places() RETURNS integer
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce((SELECT CASE WHEN jsonb_typeof(value) = 'number' THEN greatest(0, least(5, floor((value #>> '{}')::numeric)))::integer END FROM harness.policies WHERE key = 'local-content.places.money-drop'), 0)
$$;

-- Ready, on the desk, called good by a person and by nobody anything else.
CREATE FUNCTION harness.local_desk_approved(p_question uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM harness.local_desk_questions q JOIN harness.local_desk_cards c ON c.question_id = q.id AND c.market = q.country AND c.out_at IS NULL
                  WHERE q.id = p_question AND q.game = 'moneyDrop' AND q.state = 'ready'
                    AND EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = 'local-moneyDrop' AND m.shelf = 'home:' || q.country AND m.item_id = q.id::text AND m.mark = 'good')
                    AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = 'local-moneyDrop' AND m.shelf = 'home:' || q.country AND m.item_id = q.id::text AND m.mark <> 'good'))
$$;

-- Whether this player may still be shown a question that was drawn for them: a game keeps its set for the day, and a question
-- can be withdrawn, or its country switched off, before it is opened.
CREATE FUNCTION harness.local_desk_plays(p_user uuid, p_question uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT harness.local_desk_places() > 0 AND harness.local_desk_approved(p_question)
     AND EXISTS (SELECT 1 FROM harness.local_desk_questions q JOIN public.users u ON u.id = p_user
                  WHERE q.id = p_question AND q.country = harness.local_desk_country(u.country) AND harness.local_country_on(q.country))
$$;

-- What this player gets today beside the world's questions, written down as theirs. A hard one only every third day.
CREATE FUNCTION harness.local_desk_draw(p_user uuid) RETURNS TABLE (id uuid, difficulty text, prompt jsonb, options jsonb)
LANGUAGE plpgsql SET search_path = '' AS $$
#variable_conflict use_column
DECLARE
  v_day date := (now() AT TIME ZONE 'UTC')::date;
  v_places integer := harness.local_desk_places();
  v_country text := (SELECT harness.local_desk_country(u.country) FROM public.users u WHERE u.id = p_user);
BEGIN
  IF v_country IS NULL OR NOT harness.local_country_on(v_country) THEN RETURN; END IF;
  IF v_places < 1 THEN RETURN; END IF;
  -- Two tabs of one player: the second sees what the first took.
  PERFORM pg_advisory_xact_lock(hashtextextended('local-desk-draw:' || p_user, 0));
  v_places := v_places - (SELECT count(*) FROM harness.local_desk_served s WHERE s.user_id = p_user AND s.day = v_day);
  IF v_places < 1 THEN RETURN; END IF;
  RETURN QUERY
  WITH mine AS (
    SELECT q.id FROM harness.local_desk_questions q
     WHERE q.country = v_country AND harness.local_desk_approved(q.id) AND (q.difficulty <> 'hard' OR (v_day - date '2026-01-01') % 3 = 0)
       AND NOT EXISTS (SELECT 1 FROM harness.local_desk_served s WHERE s.user_id = p_user AND s.question_id = q.id)
     ORDER BY random() LIMIT v_places
  ), taken AS (
    INSERT INTO harness.local_desk_served (user_id, question_id, day) SELECT p_user, mine.id, v_day FROM mine RETURNING question_id)
  SELECT q.id, q.difficulty, q.prompt, q.options FROM taken t JOIN harness.local_desk_questions q ON q.id = t.question_id;
END $$;
REVOKE ALL ON FUNCTION harness.local_desk_draw(uuid), harness.local_desk_plays(uuid, uuid), harness.local_desk_approved(uuid), harness.local_desk_places(), harness.local_country_on(text),
  harness.local_desk_country(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION harness.local_desk_draw(uuid), harness.local_desk_plays(uuid, uuid), harness.local_desk_approved(uuid), harness.local_desk_places(), harness.local_country_on(text),
  harness.local_desk_country(text) TO service_role;
