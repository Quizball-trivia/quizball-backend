-- Local desk: campaigns. Something in a country's calendar (a derby, an anniversary, a match of the national team) over some days
-- and games: a yes makes one order a day and game, each with the day it is for. A question with such a day is never dealt before
-- it and comes first on it; later it is a question like any other. Off until local_desk.ideas.campaigns is true.
-- Locks: harness.local_desk_orders and harness.local_desk_ideas ACCESS EXCLUSIVE for a moment (a few hundred rows, no player reads them).
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE harness.local_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idea_id uuid NOT NULL UNIQUE,
  country text NOT NULL CHECK (country ~ '^[a-z]{2,8}$'),
  title jsonb NOT NULL,
  -- {what, day, url}: the day it is about, and the page that says so.
  event jsonb NOT NULL,
  starts date NOT NULL,
  ends date NOT NULL CHECK (ends >= starts),
  editor_id uuid NOT NULL,
  editor_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- From then on its questions have no day any more, and what was not written yet is not made.
  stopped_at timestamptz,
  stopped_by text
);
CREATE INDEX idx_local_campaigns_ends ON harness.local_campaigns (ends);

ALTER TABLE harness.local_desk_orders
  ADD COLUMN campaign_id uuid REFERENCES harness.local_campaigns (id),
  ADD COLUMN play_day date,
  ADD CONSTRAINT local_desk_orders_day_of_a_campaign CHECK ((campaign_id IS NULL) = (play_day IS NULL));
CREATE INDEX idx_local_desk_orders_campaign ON harness.local_desk_orders (campaign_id) WHERE campaign_id IS NOT NULL;
CREATE INDEX idx_local_desk_orders_play_day ON harness.local_desk_orders (market, game, play_day) WHERE play_day IS NOT NULL;
CREATE INDEX idx_local_desk_cards_order ON harness.local_desk_cards (order_id) WHERE order_id IS NOT NULL;

ALTER TABLE harness.local_desk_ideas
  DROP CONSTRAINT local_desk_ideas_kind_check,
  ADD CONSTRAINT local_desk_ideas_kind_check CHECK (kind IN ('questions', 'campaign'));

-- Days fans of a country wait for, found on the web, each with a page on which code found the date.
CREATE TABLE harness.local_big_days (
  country text NOT NULL CHECK (country ~ '^[a-z]{2,8}$'),
  day date NOT NULL,
  what text NOT NULL CHECK (length(what) BETWEEN 1 AND 400),
  url text NOT NULL CHECK (url ~ '^https?://'),
  seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (country, day)
);
ALTER TABLE harness.local_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.local_big_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.local_campaigns, harness.local_big_days FROM PUBLIC, anon, authenticated;
GRANT ALL ON harness.local_campaigns, harness.local_big_days TO service_role;

INSERT INTO harness.policies (key, value, note) VALUES
  ('local_desk.ideas.campaigns', 'false', 'Local desk: the ideas of one country may be campaigns too, questions over some days around a day in its calendar. Works only while local_desk.ideas.by_country is on.')
ON CONFLICT (key) DO NOTHING;
CREATE FUNCTION harness.local_campaigns_on() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'local_desk.ideas.campaigns'), false)
$$;

-- The questions of a country's game that were made for a day, from p_from on. One of a day that is over is a question like any other.
CREATE FUNCTION harness.local_play_days(p_country text, p_game text, p_from date) RETURNS TABLE (question_id uuid, day date)
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT c.question_id, min(o.play_day)
    FROM harness.local_desk_orders o JOIN harness.local_campaigns k ON k.id = o.campaign_id AND k.stopped_at IS NULL
    JOIN harness.local_desk_cards c ON c.order_id = o.id AND c.market = o.market AND c.challenge_type = o.game
   WHERE o.market = p_country AND o.game = p_game AND o.play_day >= p_from GROUP BY c.question_id
$$;

-- As before, but for the days.
CREATE OR REPLACE FUNCTION harness.local_draw(p_user uuid, p_game text, p_have uuid[] DEFAULT '{}', p_hard boolean DEFAULT false)
RETURNS TABLE (places integer, id uuid, on_shelf boolean, version text, category_id uuid, category_name jsonb, for_one_country boolean, difficulty text, prompt jsonb, explanation jsonb, payload jsonb)
LANGUAGE plpgsql SET search_path = '' AS $$
#variable_conflict use_column
DECLARE
  v_day date := (now() AT TIME ZONE 'UTC')::date;
  v_places integer := harness.local_places(p_game);
  v_country text := (SELECT harness.local_desk_country(u.country) FROM public.users u WHERE u.id = p_user);
BEGIN
  IF v_places < 1 OR v_country IS NULL OR NOT harness.local_country_on(v_country) THEN RETURN; END IF;
  -- Two tabs of one player: the second sees what the first took. (The key an older server takes for Money Drop.)
  PERFORM pg_advisory_xact_lock(hashtextextended('local-desk-draw:' || p_user, 0));
  v_places := v_places - (SELECT count(*) FROM harness.local_desk_served s WHERE s.user_id = p_user AND s.day = v_day AND s.game = p_game);
  IF v_places < 1 THEN RETURN; END IF;
  RETURN QUERY
  WITH stock AS (
    SELECT q.id, false AS on_shelf, q.category_id, k.name AS category_name, q.visibility = 'local' AS for_one_country, q.difficulty, q.prompt, q.explanation, p.payload
      FROM public.daily_home_items h JOIN public.questions q ON q.id = h.question_id AND q.status = 'published' JOIN public.question_payloads p ON p.question_id = q.id JOIN public.categories k ON k.id = q.category_id
     WHERE h.challenge_type = p_game AND h.market = v_country AND h.ready_at IS NOT NULL AND h.out_at IS NULL
  ), never_had AS MATERIALIZED (
    SELECT s.* FROM stock s LEFT JOIN harness.local_play_days(v_country, p_game, v_day) d ON d.question_id = s.id
     WHERE s.id <> ALL (p_have) AND (d.day IS NULL OR d.day = v_day) AND (s.difficulty <> 'hard' OR p_hard OR (v_day - date '2026-01-01') % 3 = 0)
       AND NOT EXISTS (SELECT 1 FROM harness.local_desk_served x WHERE x.user_id = p_user AND x.question_id = s.id)
       AND NOT EXISTS (SELECT 1 FROM public.daily_challenge_served_questions x WHERE x.user_id = p_user AND x.question_id = s.id)
     -- What was made for today comes first.
     ORDER BY d.day IS NULL, random()
  )
  -- Asked one after the other until there are enough.
  SELECT v_places, n.id, n.on_shelf, harness.local_whole(n.id), n.category_id, n.category_name, n.for_one_country, n.difficulty, n.prompt, n.explanation, n.payload
    FROM never_had n WHERE harness.local_item_open(p_game, v_country, n.id) LIMIT v_places + 10;
END $$;

-- As before, and for a day to come as well: a set can be chosen the day before. `due`: those that were made for that day. A server
-- from before asks with the country alone and gets today.
DROP FUNCTION harness.local_open_now(text);
CREATE FUNCTION harness.local_open_now(p_country text, p_day date DEFAULT (now() AT TIME ZONE 'UTC')::date) RETURNS TABLE (game text, places integer, soft uuid[], hard uuid[], due uuid[])
LANGUAGE sql STABLE SET search_path = '' AS $$
  -- A Countdown is two rounds, whatever its settings say.
  WITH games AS (SELECT g.game, least(harness.local_places(g.game), g.most, coalesce((s.settings ->> g.count)::integer, 0)) AS places
                   FROM (VALUES ('moneyDrop', 'questionCount', 5), ('careerPath', 'questionCount', 5), ('missingXi', 'squadCount', 5), ('countdown', 'roundCount', 2)) AS g (game, count, most)
                   JOIN public.daily_challenge_configs s ON s.challenge_type = g.game AND s.is_active
                  WHERE harness.local_country_on(p_country))
  SELECT g.game, g.places, coalesce(array_agg(q.id) FILTER (WHERE q.difficulty <> 'hard'), '{}'), coalesce(array_agg(q.id) FILTER (WHERE q.difficulty = 'hard'), '{}'), coalesce(array_agg(q.id) FILTER (WHERE q.due), '{}')
    FROM games g LEFT JOIN LATERAL (
      SELECT q.id, q.difficulty, d.day IS NOT NULL AS due FROM public.daily_home_items h JOIN public.questions q ON q.id = h.question_id AND q.status = 'published' JOIN public.question_payloads p ON p.question_id = q.id
        LEFT JOIN harness.local_play_days(p_country, g.game, p_day) d ON d.question_id = q.id
       WHERE (d.day IS NULL OR d.day = p_day) AND h.challenge_type = g.game AND h.market = p_country AND h.ready_at IS NOT NULL AND h.out_at IS NULL
         -- What these two games leave out of their own accord.
         AND (g.game <> 'moneyDrop' OR coalesce(jsonb_typeof(p.payload -> 'image'), 'null') = 'null') AND (g.game <> 'missingXi' OR jsonb_typeof(p.payload -> 'verified') = 'object')
         AND harness.local_item_open(g.game, p_country, q.id)) q ON true
   WHERE g.places > 0 GROUP BY g.game, g.places
$$;

CREATE OR REPLACE FUNCTION harness.local_idea_countries(p_day date) RETURNS text[]
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH listed AS (SELECT c, n FROM jsonb_array_elements_text((SELECT value FROM harness.policies WHERE key = 'local-content.countries' AND jsonb_typeof(value) = 'array')) WITH ORDINALITY AS x (c, n)),
       daily AS (SELECT c FROM jsonb_array_elements_text((SELECT value FROM harness.policies WHERE key = 'local_desk.ideas.every_day' AND jsonb_typeof(value) = 'array')) AS c),
       turns AS (SELECT c, n, c IN (SELECT c FROM daily) AS every, row_number() OVER (PARTITION BY c IN (SELECT c FROM daily) ORDER BY n) AS nth, count(*) OVER (PARTITION BY c IN (SELECT c FROM daily)) AS many FROM listed)
  SELECT coalesce(array_agg(c ORDER BY every DESC, n), '{}') FROM turns WHERE every
     -- A big day comes that nobody has suggested anything for: that country is looked at every morning.
     OR (harness.local_campaigns_on() AND EXISTS (SELECT 1 FROM harness.local_big_days b WHERE b.country = turns.c AND b.day BETWEEN p_day + 3 AND p_day + 14
           AND NOT EXISTS (SELECT 1 FROM harness.local_desk_ideas i WHERE i.country = b.country AND i.kind = 'campaign' AND i.plan -> 'event' ->> 'day' = b.day::text)))
     OR (2 * nth <= many + 1) = ((p_day - date '2026-01-01') % 2 = 0)
$$;

CREATE OR REPLACE FUNCTION harness.claim_local_desk_job(p_worker text, p_lease_seconds integer, p_games text[]) RETURNS SETOF harness.local_desk_jobs
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_local timestamp := now() AT TIME ZONE 'Asia/Tbilisi';
  -- Said by a worker that makes the ideas of one country in a run.
  v_country boolean := coalesce('ideas:country' = ANY (p_games), false);
  e record;
  j harness.local_desk_jobs;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 30 AND 3600 THEN RAISE EXCEPTION 'lease must be 30..3600 seconds' USING ERRCODE = '22023'; END IF;
  -- While orders are off nothing is handed out, but a job whose worker stopped is still taken from it: whoever takes the desk
  -- back waits until none is running.
  IF harness.local_desk_orders_for() = 'off' AND NOT EXISTS (SELECT 1 FROM harness.local_desk_jobs WHERE status = 'running' AND lease_until < now()) THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('harness.claim_job'));

  -- Jobs whose worker stopped.
  FOR e IN SELECT id, order_id FROM harness.local_desk_jobs WHERE status = 'running' AND lease_until < now() ORDER BY order_id NULLS FIRST, id LOOP
    PERFORM 1 FROM harness.local_desk_orders WHERE id = e.order_id FOR UPDATE;
    UPDATE harness.local_desk_jobs
       SET status = CASE WHEN attempts < max_attempts THEN 'queued' ELSE 'failed' END, error = 'the worker stopped before finishing',
           finished_at = CASE WHEN attempts < max_attempts THEN NULL ELSE now() END, lease_owner = NULL, lease_token = NULL, lease_until = NULL
     WHERE id = e.id AND status = 'running' AND lease_until < now() RETURNING * INTO j;
    IF j.status = 'failed' THEN PERFORM harness.local_desk_gave_up(j.id, 'broken'); END IF;
  END LOOP;
  IF harness.local_desk_orders_for() = 'off' THEN RETURN; END IF;

  -- Yesterday's ideas come too late, and nobody waits longer than two days for an order.
  UPDATE harness.local_desk_jobs SET status = 'failed', error = 'its day is over', finished_at = now() WHERE kind = 'local_ideas' AND status = 'queued' AND idea_day < v_local::date;
  FOR e IN SELECT id FROM harness.local_desk_orders WHERE state IN ('queued', 'running') AND created_at < now() - interval '48 hours' ORDER BY id FOR UPDATE LOOP
    PERFORM harness.local_desk_end(e.id, 'waited');
  END LOOP;

  -- An idea nobody decided on for two days is about a morning that is over.
  -- A campaign waits as long as it can still be made in time.
  UPDATE harness.local_desk_ideas SET status = 'expired' WHERE status = 'new' AND CASE kind WHEN 'campaign' THEN (plan ->> 'starts')::date <= (now() AT TIME ZONE 'UTC')::date ELSE created_at < now() - interval '48 hours' END;

  PERFORM harness.local_ideas_begin();
  IF harness.local_desk_shut() IS NOT NULL THEN RETURN; END IF;

  -- The order is taken before the job, as everywhere. An older server cancels the order alone: its jobs go here.
  FOR e IN
    SELECT c.id, c.order_id FROM harness.local_desk_jobs c JOIN harness.agents a ON a.slug = c.agent_slug
     WHERE c.status = 'queued' AND c.not_before <= now() AND a.status = 'active' AND c.game = ANY (p_games) AND (c.kind <> 'local_ideas' OR (harness.local_ideas_counts(c) AND (c.country IS NULL OR v_country)))
     ORDER BY c.created_at LIMIT 20
  LOOP
    IF NOT harness.local_desk_goes_on(e.order_id) THEN CONTINUE; END IF;
    UPDATE harness.local_desk_jobs SET status = 'running', lease_owner = p_worker, lease_token = gen_random_uuid(), lease_until = now() + make_interval(secs => p_lease_seconds), lease_seconds = p_lease_seconds,
           attempts = attempts + 1, started_at = now(), run_id = NULL
     WHERE id = e.id AND status = 'queued' RETURNING * INTO j;
    CONTINUE WHEN NOT FOUND;
    RETURN NEXT j;
    RETURN;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION harness.local_desk_job_done(p_job uuid, p_token uuid, p_result jsonb) RETURNS text
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  j harness.local_desk_jobs;
  r harness.runs;
  q harness.local_desk_questions;
  b harness.local_desk_briefs;
  v_next text;
  v_input jsonb := '{}';
  v_right jsonb;
  v_asked text[];
BEGIN
  IF NOT harness.local_desk_goes_on((SELECT order_id FROM harness.local_desk_jobs WHERE id = p_job)) THEN RETURN 'stale'; END IF;
  SELECT * INTO j FROM harness.local_desk_jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token AND lease_until > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN 'stale'; END IF;
  SELECT * INTO r FROM harness.runs WHERE id = j.run_id AND status = 'succeeded';
  IF NOT FOUND THEN RAISE EXCEPTION 'no finished run stands behind this result'; END IF;
  -- Of another day, or of the way this morning did not begin with: it says nothing any more, and no idea goes for it.
  IF j.kind = 'local_ideas' AND NOT harness.local_ideas_counts(j) THEN
    UPDATE harness.local_desk_jobs SET status = 'cancelled', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL, error = 'its morning is over, or began another way' WHERE id = p_job;
    RETURN 'stale';
  END IF;
  UPDATE harness.local_desk_jobs SET status = 'done', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL, error = NULL, dropped = p_result -> 'dropped' WHERE id = p_job;

  IF j.kind = 'local_ideas' AND j.country IS NOT NULL THEN
    -- Switched off while they were made, or a match with one page alone (a worker from before): the other ideas come all the same.
    p_result := jsonb_set(p_result, '{ideas}', (SELECT coalesce(jsonb_agg(i ORDER BY n), '[]') FROM jsonb_array_elements(p_result -> 'ideas') WITH ORDINALITY AS x (i, n)
      WHERE i ->> 'kind' IS DISTINCT FROM 'campaign' OR (harness.local_campaigns_on() AND coalesce(i -> 'event' -> 'past' = 'true' OR (i -> 'event' -> 'past' = 'false' AND i -> 'event' ? 'also'), false))));
    IF jsonb_array_length(p_result -> 'ideas') NOT BETWEEN 1 AND 3 THEN RAISE EXCEPTION 'a country has 1 to 3 ideas a morning'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_result -> 'ideas') AS i WHERE i ->> 'country' IS DISTINCT FROM j.country) THEN RAISE EXCEPTION 'an idea of another country'; END IF;
    INSERT INTO harness.local_big_days (country, day, what, url)
    SELECT DISTINCT ON (d ->> 'day') j.country, (d ->> 'day')::date, d ->> 'what', d ->> 'url' FROM jsonb_array_elements(coalesce(p_result -> 'big_days', '[]')) AS d ON CONFLICT (country, day) DO UPDATE SET seen_at = now();
    -- An open campaign waits for its own time.
    UPDATE harness.local_desk_ideas SET status = 'expired' WHERE status = 'new' AND country = j.country AND kind = 'questions';
    INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan, kind, place)
    SELECT 'new', j.idea_day, j.country, i ->> 'topic', i || jsonb_build_object('game', j.game), coalesce(i ->> 'kind', 'questions'), n FROM jsonb_array_elements(p_result -> 'ideas') WITH ORDINALITY AS x (i, n);
    RETURN 'ok';
  END IF;

  IF j.kind = 'local_ideas' THEN
    IF jsonb_array_length(p_result -> 'ideas') NOT BETWEEN 3 AND 5 THEN RAISE EXCEPTION 'a morning has 3 to 5 ideas'; END IF;
    -- Only the countries it was asked about, and of those the ones it brought something for: the others keep what they have.
    v_asked := (SELECT countries FROM harness.local_idea_mornings WHERE day = j.idea_day);
    UPDATE harness.local_desk_ideas SET status = 'expired' WHERE status = 'new' AND kind = 'questions' AND country = ANY (v_asked) AND country IN (SELECT i ->> 'country' FROM jsonb_array_elements(p_result -> 'ideas') AS i);
    INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan)
    SELECT 'new', j.idea_day, i ->> 'country', i ->> 'topic', i || jsonb_build_object('game', j.game) FROM jsonb_array_elements(p_result -> 'ideas') AS i WHERE i ->> 'country' = ANY (v_asked);
    RETURN 'ok';
  END IF;

  SELECT * INTO b FROM harness.local_desk_briefs WHERE id = j.brief_id;
  IF j.kind = 'local_write' THEN
    WITH added AS (
      INSERT INTO harness.local_desk_questions (brief_id, order_id, country, game, difficulty, prompt, options, why_local, writer_run, writer_maker, writer_model)
      SELECT b.id, b.order_id, b.country, b.game, w ->> 'difficulty', w -> 'prompt',
             (SELECT jsonb_agg(jsonb_build_object('id', gen_random_uuid(), 'text', o -> 'text', 'is_correct', (o ->> 'is_correct')::boolean) ORDER BY n) FROM jsonb_array_elements(w -> 'options') WITH ORDINALITY AS x (o, n)),
             w ->> 'why_local', r.id, r.provider, r.model
        FROM jsonb_array_elements(p_result -> 'questions') WITH ORDINALITY AS y (w, nth) WHERE nth <= b.wanted
      ON CONFLICT DO NOTHING
      RETURNING id)
    INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, order_id, country, brief_id, question_id)
    SELECT 'local_check', 'local-checker', b.game, b.order_id, b.country, b.id, id FROM added;
    PERFORM harness.local_desk_settle(j.order_id);
    RETURN 'ok';
  END IF;

  SELECT * INTO q FROM harness.local_desk_questions WHERE id = j.question_id FOR UPDATE;
  IF j.kind IN ('local_check', 'local_prove', 'local_compare') THEN
    IF NOT (p_result ->> 'pass')::boolean THEN
      -- The words do not say it: another page is looked for, three times in all.
      IF j.kind = 'local_prove' AND q.checks < 3 THEN
        UPDATE harness.local_desk_questions SET proof = NULL, passage = NULL, updated_at = now() WHERE id = q.id;
        v_next := 'local_check'; v_input := jsonb_build_object('failed', p_result ->> 'note');
      ELSE
        UPDATE harness.local_desk_questions SET state = 'refused', refused_why = CASE j.kind WHEN 'local_prove' THEN 'page' ELSE coalesce(p_result ->> 'why', 'repeat') END,
               note = left(p_result ->> 'note', 600), updated_at = now() WHERE id = q.id;
      END IF;
    ELSIF j.kind = 'local_check' THEN
      UPDATE harness.local_desk_questions SET proof = p_result -> 'proof', passage = p_result ->> 'passage', checks = checks + 1, why_local = coalesce(p_result ->> 'why_local', why_local),
             checker_run = r.id, checker_maker = r.provider, checker_model = r.model, updated_at = now() WHERE id = q.id;
      IF (p_result -> 'proof') IS NULL THEN RAISE EXCEPTION 'a check passes only with its page'; END IF;
      v_next := 'local_prove';
    ELSIF j.kind = 'local_prove' THEN
      UPDATE harness.local_desk_questions SET prover_run = r.id, prover_maker = r.provider, prover_model = r.model, updated_at = now() WHERE id = q.id;
      v_next := 'local_compare';
    ELSE
      UPDATE harness.local_desk_questions SET state = 'checked', compared = (p_result ->> 'compared')::integer, comparer_run = r.id, comparer_maker = r.provider, comparer_model = r.model, updated_at = now() WHERE id = q.id;
      v_next := 'local_translate';
    END IF;
  ELSIF j.kind = 'local_translate' THEN
    -- The English and the right option are the checked ones; a translation only adds languages.
    UPDATE harness.local_desk_questions SET state = 'translated', translations = translations + 1,
           prompt = prompt || coalesce((SELECT jsonb_object_agg(l, t -> 'prompt') FROM jsonb_each(p_result -> 'texts') AS x (l, t) WHERE l <> 'en'), '{}'),
           options = (SELECT jsonb_agg(jsonb_set(o, '{text}', (o -> 'text') || coalesce((SELECT jsonb_object_agg(l, t -> 'options' -> (n::integer - 1)) FROM jsonb_each(p_result -> 'texts') AS x (l, t) WHERE l <> 'en'), '{}')) ORDER BY n)
                        FROM jsonb_array_elements(options) WITH ORDINALITY AS y (o, n)),
           translator_run = r.id, translator_maker = r.provider, translator_model = r.model, updated_at = now()
     WHERE id = q.id AND state = 'checked';
    v_next := 'local_read';
  ELSIF (p_result ->> 'pass')::boolean THEN
    UPDATE harness.local_desk_questions SET state = 'ready', reader_run = r.id, reader_maker = r.provider, reader_model = r.model, updated_at = now() WHERE id = q.id AND state = 'translated' RETURNING * INTO q;
    v_right := (SELECT o -> 'text' FROM jsonb_array_elements(q.options) AS o WHERE (o ->> 'is_correct')::boolean);
    INSERT INTO harness.local_desk_cards (challenge_type, market, question_id, order_id, difficulty, all_passed, preview_en, preview_ka, proof, checks)
    SELECT q.game, q.country, q.id, q.order_id, q.difficulty, true, seen.en, seen.ka,
           jsonb_build_object('quote', concat_ws(E'\n', q.proof ->> 'heading', q.proof ->> 'quote'), 'sourceTitle', q.proof ->> 'title', 'sourceUrl', q.proof ->> 'url'),
           jsonb_build_array(
             jsonb_build_object('key', 'a', 'state', 'passed', 'detail', format('%s found our answer in these words alone', q.prover_model)),
             jsonb_build_object('key', 'b', 'state', 'passed', 'detail', format('%s wrote it, %s answered it alone', q.writer_model, q.checker_model)),
             jsonb_build_object('key', 'c', 'state', 'passed', 'detail', q.why_local),
             jsonb_build_object('key', 'd', 'state', 'passed', 'detail', format('held against %s questions', q.compared)),
             jsonb_build_object('key', 'e', 'state', 'passed', 'detail', 'is a guess'),
             jsonb_build_object('key', 'f', 'state', 'passed', 'detail', format('%s translated it, %s read it', q.translator_model, q.reader_model)))
      FROM (SELECT jsonb_object_agg(l, jsonb_build_object('heading', CASE l WHEN 'ka' THEN 'ფულის წვეთი' ELSE 'Money Drop' END, 'prompt', q.prompt ->> l,
                     'options', (SELECT jsonb_agg(o -> 'text' ->> l ORDER BY n) FROM jsonb_array_elements(q.options) WITH ORDINALITY AS x (o, n)), 'expected', v_right ->> l)) AS by_lang
              FROM unnest(ARRAY['en', 'ka']) AS l) AS p, LATERAL (SELECT p.by_lang -> 'en' AS en, p.by_lang -> 'ka' AS ka) AS seen;
  ELSIF q.translations < 3 THEN
    UPDATE harness.local_desk_questions SET state = 'checked', updated_at = now() WHERE id = q.id AND state = 'translated';
    v_next := 'local_translate'; v_input := jsonb_build_object('problems', p_result -> 'problems');
  ELSE
    UPDATE harness.local_desk_questions SET state = 'refused', refused_why = 'language', note = left(p_result ->> 'problems', 600), updated_at = now() WHERE id = q.id AND state = 'translated';
  END IF;

  IF v_next IS NOT NULL THEN
    INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, order_id, country, brief_id, question_id, input)
    VALUES (v_next, CASE v_next WHEN 'local_translate' THEN 'local-helper' ELSE 'local-checker' END, j.game, j.order_id, j.country, j.brief_id, j.question_id, v_input);
  END IF;
  PERFORM harness.local_desk_settle(j.order_id);
  RETURN 'ok';
END $$;

REVOKE ALL ON FUNCTION harness.local_open_now(text, date), harness.local_play_days(text, text, date), harness.local_campaigns_on() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION harness.local_open_now(text, date), harness.local_play_days(text, text, date), harness.local_campaigns_on() TO service_role;
NOTIFY pgrst, 'reload schema';
