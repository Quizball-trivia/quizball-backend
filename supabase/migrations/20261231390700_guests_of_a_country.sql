-- The four solo games for players without an account, in a country that is switched on. Its guests get one set a day and game,
-- the same for all of them: questions of their country, and beside them the world's that no member is dealt that day, the day
-- before or the days after (src/modules/daily-challenges/guest-days.ts). A set is written down the day before it is played, so
-- every server knows in time what to keep from the members. Off: 'local-content.guests' is false, and nothing here is asked.
-- Locks: only new things.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE harness.guest_days (
  day date NOT NULL,
  game text NOT NULL CHECK (game IN ('moneyDrop', 'careerPath', 'missingXi', 'countdown')),
  -- The desk's name of the country, for its own questions; '' for the world's, which all countries share.
  country text NOT NULL,
  questions uuid[] NOT NULL CHECK (cardinality(questions) > 0),
  made_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (day, game, country)
);
ALTER TABLE harness.guest_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.guest_days FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON harness.guest_days TO service_role;

INSERT INTO harness.policies (key, value, note) VALUES ('local-content.guests', 'false', 'Players without an account may play the four solo games in the countries that are switched on. Begins at 04:00 Georgia of the day after.')
ON CONFLICT (key) DO NOTHING;

-- What every server reads once a minute: the sets of tomorrow, today and the three days before. `in_time`: written down before
-- its day began, with the time every server needs to hear of it. `open`: how many of a country's own may be played now.
CREATE FUNCTION harness.guest_days_now() RETURNS TABLE (day text, game text, country text, questions uuid[], in_time boolean, open integer)
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT s.day::text, s.game, s.country, s.questions, s.made_at < s.day::timestamp AT TIME ZONE 'UTC' - interval '5 minutes',
         CASE WHEN s.country <> '' AND s.day >= t.day AND harness.local_country_on(s.country)
              THEN (SELECT count(*)::integer FROM unnest(s.questions) AS q (id) WHERE harness.local_item_open(s.game, s.country, q.id)) ELSE 0 END
    FROM (SELECT (now() AT TIME ZONE 'UTC')::date AS day) t JOIN harness.guest_days s ON s.day BETWEEN t.day - 3 AND t.day + 1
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
REVOKE ALL ON FUNCTION harness.guest_days_now(), harness.guest_questions(text, text, uuid[]), harness.guest_plays(text, text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION harness.guest_days_now(), harness.guest_questions(text, text, uuid[]), harness.guest_plays(text, text, uuid, text) TO service_role;
