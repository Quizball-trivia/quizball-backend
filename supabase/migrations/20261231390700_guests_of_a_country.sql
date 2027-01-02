-- The four solo games for players without an account, in a country that is switched on. Its guests get one set a day and game,
-- the same for all of them and in every language: questions of their country, and beside them the world's. A set is written down
-- two days before it is played, once, and until three days after its day no member is dealt a question of it
-- (src/modules/daily-challenges/guest-days.ts). Off: 'local-content.guests' is false, the table is empty and stays so.
-- Locks: only new things.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE harness.guest_days (
  day date NOT NULL,
  game text NOT NULL CHECK (game IN ('moneyDrop', 'careerPath', 'missingXi', 'countdown')),
  -- The desk's name of the country; '' for the world's questions that the sets of all countries begin with.
  country text NOT NULL,
  -- As they are played, in this order, in every language.
  questions uuid[] NOT NULL CHECK (cardinality(questions) > 0),
  -- Which of them are the country's own, and beside each the world's question it took the place of: that one comes when it is taken out.
  own uuid[] NOT NULL DEFAULT '{}' CHECK (own <@ questions),
  instead uuid[] NOT NULL DEFAULT '{}',
  -- For one of the world's that is taken out: the first of these that is not in the set yet.
  spares uuid[] NOT NULL DEFAULT '{}',
  made_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (day, game, country),
  CHECK (cardinality(own) = cardinality(instead)), CHECK ((country = '') = (cardinality(own) = 0))
);
ALTER TABLE harness.guest_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.guest_days FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON harness.guest_days TO service_role;

INSERT INTO harness.policies (key, value, note) VALUES ('local-content.guests', 'false', 'Players without an account may play the four solo games in the countries that are switched on. Begins two days after, at 04:00 Georgia.')
ON CONFLICT (key) DO NOTHING;

-- What a server reads with its switches, in the same statement: `held`, by game, all that no member may be dealt now, and the sets
-- from yesterday on. `open`: how many of a country's own may be played now, today. Nothing at all while there is no set later than
-- three days ago.
CREATE FUNCTION harness.guest_days_now() RETURNS jsonb
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH t AS (SELECT (now() AT TIME ZONE 'UTC')::date AS day), s AS MATERIALIZED (SELECT g.*, t.day AS today FROM t JOIN harness.guest_days g ON g.day >= t.day - 3)
  SELECT CASE WHEN EXISTS (SELECT 1 FROM s) THEN jsonb_build_object(
    'held', (SELECT jsonb_object_agg(h.game, h.ids) FROM (SELECT s.game, jsonb_agg(DISTINCT q.id) AS ids FROM s CROSS JOIN LATERAL unnest(s.questions || s.instead || s.spares) AS q (id) GROUP BY 1) h),
    'sets', (SELECT coalesce(jsonb_agg(jsonb_build_object('day', s.day, 'game', s.game, 'country', s.country, 'questions', s.questions, 'own', s.own, 'instead', s.instead, 'spares', s.spares,
                      'open', CASE WHEN s.country <> '' AND s.day = s.today AND harness.local_country_on(s.country)
                                   THEN (SELECT count(*)::integer FROM unnest(s.own) AS q (id) WHERE harness.local_item_open(s.game, s.country, q.id)) ELSE 0 END) ORDER BY s.day, s.game, s.country), '[]')
               FROM s WHERE s.day >= s.today - 1)) END
$$;

-- What no member may be dealt in this game, for a server that has not read its switches lately.
CREATE FUNCTION harness.guest_held(p_game text) RETURNS SETOF uuid
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT DISTINCT q.id FROM harness.guest_days s CROSS JOIN LATERAL unnest(s.questions || s.instead || s.spares) AS q (id) WHERE s.game = p_game AND s.day >= (now() AT TIME ZONE 'UTC')::date - 3
$$;

-- Of these questions of a country those that may be played now, whole, as harness.local_draw gives them to a member.
CREATE FUNCTION harness.guest_questions(p_game text, p_country text, p_questions uuid[])
RETURNS TABLE (id uuid, version text, category_id uuid, category_name jsonb, for_one_country boolean, difficulty text, prompt jsonb, explanation jsonb, payload jsonb)
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT q.id, harness.local_whole(q.id), q.category_id, k.name, q.visibility = 'local', q.difficulty, q.prompt, q.explanation, p.payload
    FROM unnest(p_questions) WITH ORDINALITY AS w (id, n) JOIN public.questions q ON q.id = w.id AND q.status = 'published' JOIN public.question_payloads p ON p.question_id = q.id JOIN public.categories k ON k.id = q.category_id
   WHERE harness.local_item_open(p_game, p_country, q.id) ORDER BY w.n
$$;

-- Asked again when a guest opens it: as it was prepared, and still open. A set that was begun stays as it is when its country is
-- switched off, until the next day; with everything switched off it does not.
CREATE FUNCTION harness.guest_plays(p_game text, p_country text, p_question uuid, p_version text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM harness.policies WHERE key = 'local-content.on' AND value = 'true'::jsonb)
     AND coalesce(p_version = harness.local_whole(p_question), false) AND harness.local_item_open(p_game, p_country, p_question)
$$;
REVOKE ALL ON FUNCTION harness.guest_days_now(), harness.guest_held(text), harness.guest_questions(text, text, uuid[]), harness.guest_plays(text, text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION harness.guest_days_now(), harness.guest_held(text), harness.guest_questions(text, text, uuid[]), harness.guest_plays(text, text, uuid, text) TO service_role;
